import * as Gfx from 'three';
import { type Chart } from './Chart';
import { type ChartPane } from './ChartPane';
import { RendererRenderPass } from './../../rendering/RendererRenderPass';
import { Renderer } from './../Renderer';

/**
 * Last-applied visual state of a label, used to avoid redundant style/text writes.
 */
interface LabelState {
    x: number;
    y: number;
    opacity: number;
    visible: boolean;
    text: string;
}

export class ChartGrid extends Gfx.Object3D
{
    /**
     * Unique identifier for the chart. It's not the id of the Object3D as we need the id to be persistent across sessions.
     */
    public uuid: string = crypto.randomUUID();

    /**
     * The chart that this grid belongs to.
     */
    public chart: Chart;

    /**
     * The pane this grid draws.
     *
     * The grid is positioned at the pane's vertical offset, so all of its geometry and labels are
     * expressed in pane-local coordinates (`y` spans `0 .. pane.height`).
     */
    public pane: ChartPane;

    /**
     * Tracks the number of grid lines to avoid unnecessary buffer reallocations.
     */
    private numAllocatedGridLines: number = -1;

    /**
     * Cached position buffer attribute to avoid reallocation when positions don't increase.
     */
    private gfxPositionBuffer: Gfx.Float32BufferAttribute | null = null;

    /**
     * Cached per-vertex color buffer (RGBA) for edge-proximity fading.
     */
    private gfxColorBuffer: Gfx.Float32BufferAttribute | null = null;

    
    /**
     * Temporary vector used for calculations to avoid creating new instances repeatedly.
     */
    private _tempVector: Gfx.Vector3 = new Gfx.Vector3();

    /**
     * Cached last-applied visual state per label, used to skip redundant DOM writes
     * (style/text mutations are expensive and were causing layout thrashing every frame).
     */
    private labelStateCache: WeakMap<HTMLDivElement, LabelState> = new WeakMap();

    /**
     * Frame id (see Renderer.frameId) at which layout/colors/labels were last recomputed, used to
     * avoid redoing that work when updateMatrixWorld() is invoked multiple times within the same
     * real frame (e.g. by SSAA's multiple internal render() calls) — this was the main source of
     * the label DOM updates running far more often than once per displayed frame.
     */
    private lastUpdatedFrameId: number = -1;

    /**
     * Time steps (ms) a vertical line may be spaced by, ascending. Steps below 5 minutes are never
     * used, so an M1 chart gets lines every 5 minutes.
     */
    private static readonly TIME_STEPS_MS: number[] = [
        5, 10, 15, 30, 60, 120, 180, 240, 360, 720, 1440, 2880, 10080, 20160, 43200, 129600, 262800, 525600,
    ].map(minutes => minutes * 60_000);

    /**
     * Minimum on-screen distance between two adjacent vertical labels, in CSS pixels.
     *
     * A date label is about 60 px wide, so anything below this makes neighbouring labels overlap.
     * The spacing is measured in screen space rather than in world units, because the world-space
     * distance between two labels shrinks as the camera moves away — a fixed world-space limit
     * would let the labels collide as soon as the user zooms out.
     */
    private static readonly MIN_LABEL_PIXEL_DISTANCE: number = 80;

    /**
     * World units covered by one screen pixel at the pane's plane.
     *
     * Derived from the pane's projected width, so it stays correct while the camera moves, rotates
     * or the viewport is resized. Returns 0 when the projection is not available yet.
     */
    private getWorldPerPixel(): number {
        const pass = RendererRenderPass.Current;
        const camera = pass?.camera?.native;
        const container = pass?.renderer.container;

        if (!camera || !container)
            return 0;
        const width = container.clientWidth;

        if (width <= 0)
            return 0;

        const bbox = this.pane.getLocalBBox();

        this._tempVector.set(bbox.min.x, bbox.min.y, 0).applyMatrix4(this.matrixWorld).project(camera);
        const leftX = this._tempVector.x;

        this._tempVector.set(bbox.max.x, bbox.min.y, 0).applyMatrix4(this.matrixWorld).project(camera);
        const rightX = this._tempVector.x;

        // NDC spans -1..1, i.e. two units across the whole viewport.
        const pixelWidth = Math.abs(rightX - leftX) / 2 * width;

        if (!Number.isFinite(pixelWidth) || pixelWidth <= 0)
            return 0;

        return this.pane.width / pixelWidth;
    }

    /**
     * Vertical line positions computed for `verticalLinesFrameId`, or `null` when stale.
     *
     * The step depends on the camera distance, so the positions are recomputed every frame. They
     * are cached within a frame because the layout, the colors and the labels all need them.
     */
    private verticalLinesCache: { x: number; timeMs: number }[] | null = null;

    /** Frame id (see Renderer.frameId) the cached vertical line positions belong to. */
    private verticalLinesFrameId: number = -1;

    /**
     * Returns the vertical grid lines: their world-space X position and the time they mark.
     *
     * Lines sit on round times (e.g. 00:00, 00:05, ...), using the smallest step that is not
     * shorter than a bar and keeps the visible line count within `maxVerticalLines`. A line may
     * fall between bars, or before the first bar. Lines outside the chart are dropped.
     *
     * The step is also chosen so that two adjacent labels stay at least
     * `MIN_LABEL_PIXEL_DISTANCE` apart on screen. Because the steps are discrete, moving the camera
     * away makes the grid jump to the next coarser step — first showing half of the lines, then
     * half of those again — instead of letting the labels overlap.
     *
     * Both the rendered lines and their labels use this, so they cannot drift apart.
     */
    public getVerticalLinePositions(): { x: number; timeMs: number }[] {
        if (this.verticalLinesCache !== null && this.verticalLinesFrameId === Renderer.frameId)
            return this.verticalLinesCache;

        const lines = this.computeVerticalLinePositions();

        this.verticalLinesCache = lines;
        this.verticalLinesFrameId = Renderer.frameId;

        return lines;
    }

    /**
     * Computes the vertical grid lines for the current camera distance.
     */
    private computeVerticalLinePositions(): { x: number; timeMs: number }[] {
        const chart = this.chart;
        const bbox = this.pane.getLocalBBox();
        const wpb = chart.worldPerBar;
        const barMs = chart.barDurationMs;

        if (!Number.isFinite(wpb) || wpb <= 0 || barMs <= 0)
            return [];

        const left = bbox.min.x;
        const origin = -this.pane.width / 2 - chart.scrollX;

        // Bar `f` (fractional dataset index) is drawn at `origin + (f + 1) * wpb`.
        const indexAtX = (x: number): number => (x - origin) / wpb - 1;
        const xAtIndex = (index: number): number => origin + (index + 1) * wpb;

        const tMin = chart.timeAtFractionalIndex(indexAtX(left));
        const tMax = chart.timeAtFractionalIndex(indexAtX(bbox.max.x));

        if (tMin === null || tMax === null)
            return [];

        // The minimum spacing is expressed in world units, but derived from the on-screen distance
        // the labels need, so it follows the camera distance.
        const worldPerPixel = this.getWorldPerPixel();
        const minDistance = worldPerPixel > 0
            ? ChartGrid.MIN_LABEL_PIXEL_DISTANCE * worldPerPixel
            : chart.minVerticalLineDistance;

        let step = ChartGrid.TIME_STEPS_MS[ChartGrid.TIME_STEPS_MS.length - 1];

        for (const candidate of ChartGrid.TIME_STEPS_MS) {
            if (candidate < barMs)
                continue;

            const tooMany = (tMax - tMin) / candidate > chart.maxVerticalLines;
            const tooClose = candidate / barMs * wpb < minDistance;

            if (!tooMany && !tooClose) {
                step = candidate;
                break;
            }
        }

        // Labels show local wall-clock time shifted by -1h (see formatDate), so round in that space.
        // Weeks start on Monday; the epoch (a Thursday) is 4 days earlier.
        const shift = -3_600_000 - new Date(tMin).getTimezoneOffset() * 60_000;
        const weekOffset = step % (7 * 86_400_000) === 0 ? 4 * 86_400_000 : 0;
        const toWall = (t: number): number => t + shift - weekOffset;

        const first = Math.ceil(toWall(tMin) / step);
        const last = Math.floor(toWall(tMax) / step);
        const lines: { x: number; timeMs: number }[] = [];

        // One extra slot covers the case where a line lands exactly on the right edge.
        for (let k = first; k <= last && lines.length < chart.maxVerticalLines + 1; k++) {
            const timeMs = k * step - shift + weekOffset;
            const index = chart.fractionalIndexAtTime(timeMs);

            if (index === null)
                continue;

            const x = xAtIndex(index);

            if (x >= left - 1e-9 && x <= bbox.max.x + 1e-9)
                lines.push({ x, timeMs });
        }

        return lines;
    }

    /**
     * The grid lines of the chart.
     */
    public gfxGridLines: Gfx.LineSegments = new Gfx.LineSegments(
        new Gfx.BufferGeometry(),
        new Gfx.ShaderMaterial({
            vertexShader: `
                attribute vec4 lineColor;
                varying vec4 vLineColor;
                void main() {
                    vLineColor = lineColor;
                    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
                }
            `,
            fragmentShader: `
                precision mediump float;
                varying vec4 vLineColor;
                void main() {
                    if (vLineColor.a < 0.01) discard;
                    gl_FragColor = vLineColor;
                }
            `,
            transparent: true,
            // The grid is transparent and sits behind the series, so it must not write depth —
            // otherwise it would occlude the bars and lines drawn after it.
            depthWrite: false,
        })
    );

    /**
     * Container for all the labels of the chart grid.
     */
    private labelsDOM: HTMLDivElement = document.createElement('div');

    /**
     * Labels for the horizontal and vertical grid lines of the chart.
     */
    private labelsHorizontalLinesLeftDOM: HTMLDivElement = document.createElement('div');

    /**
     * Labels for the horizontal grid lines on the right side of the chart.
     */
    private labelsHorizontalLinesRightDOM: HTMLDivElement = document.createElement('div');

    /**
     * Labels for the vertical grid lines at the bottom of the chart.
     */
    private labelsVerticalLinesBottomDOM: HTMLDivElement = document.createElement('div');

    /**
     * Labels for the last-price lines of each price indicator.
     */
    private labelsLastPriceDOM: HTMLDivElement = document.createElement('div');

    /**
     * Tooltip shown when hovering over a last-price label.
     */
    private domLastPriceHover: HTMLDivElement = document.createElement('div');

    /**
     * Whether the last-price tooltip has been attached to the document.
     */
    private lastPriceHoverAttached: boolean = false;

    /**
     * Moves the last-price tooltip next to the mouse cursor.
     */
    private positionLastPriceHover = (event: MouseEvent): void => {
        this.domLastPriceHover.style.left = `${event.pageX + 10}px`;
        this.domLastPriceHover.style.top = `${event.pageY + 10}px`;

        if (this.lastPriceLabelHovered)
            this.updateLastPriceHoverContent(event.clientY);
    };

    /**
     * Whether the mouse is currently over one of the last-price labels.
     */
    private lastPriceLabelHovered: boolean = false;

    /**
     * Lists every last-price line whose label is within reach of the mouse's vertical position, nearest first.
     */
    private updateLastPriceHoverContent(mouseY: number): void {
        const lines = this.pane.lastPriceLines;
        const reach = 16;
        const nearby: { distance: number; html: string }[] = [];

        for (let i = 0; i < lines.length; i++) {
            const label = this.labelsLastPriceDOM.children[i] as HTMLDivElement | undefined;

            if (!label || label.style.display === 'none')
                continue;

            const rect = label.getBoundingClientRect();
            const distance = Math.abs((rect.top + rect.bottom) / 2 - mouseY);

            if (distance > reach)
                continue;

            const line = lines[i];
            const color = `#${line.color.toString(16).padStart(6, '0')}`;
            const value = line.value.toFixed(this.pane.priceDigits);

            // Same layout as the chart's bar tooltip: colored indicator name, then the bolded
            // value title followed by the value (e.g. "OHLC: Close 1.09772").
            const name = this.chart.getIndicatorDisplayName(line) || 'Series';
            const valueHtml = line.valueTitle
                ? `<b>${ChartGrid.escapeHtml(line.valueTitle)}</b> ${value}`
                : value;

            nearby.push({
                distance,
                html: `<span style="color:${color}">${ChartGrid.escapeHtml(name)}</span>: ${valueHtml}`,
            });
        }

        nearby.sort((a, b) => a.distance - b.distance);

        this.domLastPriceHover.innerHTML = nearby.map(entry => entry.html).join('<br>');
        this.domLastPriceHover.style.display = nearby.length > 0 ? 'block' : 'none';
    }

    /**
     * Construtor.
     *
     * @param chart The chart the grid belongs to.
     * @param pane The pane the grid draws. The grid is moved to the pane's vertical offset, so its
     * geometry and labels stay in pane-local coordinates.
     */
    public constructor(chart: Chart, pane: ChartPane) {
        super();

        this.chart = chart;
        this.pane = pane;

        this.gfxGridLines.frustumCulled = false;

        this.add(this.gfxGridLines);
    }

    /**
     * Layouts the grid lines of the chart. This will be called whenever the chart is updated.
     *
     * The chart is flat (2D), so the grid consists of horizontal and vertical lines only, all
     * lying in the z = 0 plane. Horizontal lines scroll vertically, vertical lines horizontally.
     */
    public layoutGridLines(): void {
        if (!this.chart) {
            console.warn('No chart set for the grid.');
            return;
        }

        const pane = this.pane;
        const bbox = pane.getLocalBBox();
        const chartWidth  = pane.width;
        const chartHeight = pane.height;

        if (!Number.isFinite(chartWidth) || !Number.isFinite(chartHeight) || chartWidth <= 0 || chartHeight <= 0)
            return;

        const numLinesHorizontal = pane.maxHorizontalLines;
        const verticalLinePositions = this.getVerticalLinePositions();
        const numLinesVertical   = verticalLinePositions.length;
        const lastPriceLines     = pane.lastPriceLines;
        const numLines           = numLinesVertical + numLinesHorizontal + lastPriceLines.length;

        const lineDistanceHorizontal = chartHeight / numLinesHorizontal;

        // Reallocate the GPU buffer only when line counts change.
        if (numLines !== this.numAllocatedGridLines) {
            // One line pair per grid line, plus the four border edges.
            const totalLinePairs = numLinesHorizontal + numLinesVertical + lastPriceLines.length + 4;
            const requiredBufferLength = totalLinePairs * 6;

            if (!this.gfxPositionBuffer || requiredBufferLength > this.gfxPositionBuffer.array.length) {
                this.gfxPositionBuffer = new Gfx.Float32BufferAttribute(new Float32Array(requiredBufferLength), 3);
                this.gfxGridLines.geometry.setAttribute('position', this.gfxPositionBuffer);
            }

            const requiredColorBufferLength = (requiredBufferLength / 3) * 4;
            if (!this.gfxColorBuffer || requiredColorBufferLength > this.gfxColorBuffer.array.length) {
                this.gfxColorBuffer = new Gfx.Float32BufferAttribute(new Float32Array(requiredColorBufferLength), 4);
                this.gfxGridLines.geometry.setAttribute('lineColor', this.gfxColorBuffer);
            }

            this.numAllocatedGridLines = numLines;
        }

        if (!this.gfxPositionBuffer)
            return;

        let shiftY = this.pane.scrollY % lineDistanceHorizontal;

        if (shiftY < 0)
            shiftY += lineDistanceHorizontal;

        // Always rewrite positions so scroll shifts are applied every frame.
        const arr = this.gfxPositionBuffer.array as Float32Array;
        let idx = 0;

        // Horizontal lines, scrolled vertically.
        for (let i = 0; i < numLinesHorizontal; i++) {
            const y = bbox.min.y + ((chartHeight * (i / numLinesHorizontal) + shiftY) % chartHeight);
            arr[idx++] = bbox.min.x; arr[idx++] = y; arr[idx++] = 0;
            arr[idx++] = bbox.max.x; arr[idx++] = y; arr[idx++] = 0;
        }

        // Vertical lines, scrolled horizontally, placed on round times. None is outside the chart.
        for (const { x } of verticalLinePositions) {
            arr[idx++] = x; arr[idx++] = bbox.min.y; arr[idx++] = 0;
            arr[idx++] = x; arr[idx++] = bbox.max.y; arr[idx++] = 0;
        }

        // One extra horizontal line per price indicator, marking its last value.
        for (const line of lastPriceLines) {
            // Clamped so a line scrolled out of the chart stays on its border instead of leaving it.
            const y = Math.max(bbox.min.y, Math.min(bbox.max.y, line.worldY));
            arr[idx++] = bbox.min.x; arr[idx++] = y; arr[idx++] = 0;
            arr[idx++] = bbox.max.x; arr[idx++] = y; arr[idx++] = 0;
        }

        // Border edges: top, bottom, left and right.
        arr[idx++] = bbox.min.x; arr[idx++] = bbox.max.y; arr[idx++] = 0;
        arr[idx++] = bbox.max.x; arr[idx++] = bbox.max.y; arr[idx++] = 0;

        arr[idx++] = bbox.min.x; arr[idx++] = bbox.min.y; arr[idx++] = 0;
        arr[idx++] = bbox.max.x; arr[idx++] = bbox.min.y; arr[idx++] = 0;

        arr[idx++] = bbox.min.x; arr[idx++] = bbox.min.y; arr[idx++] = 0;
        arr[idx++] = bbox.min.x; arr[idx++] = bbox.max.y; arr[idx++] = 0;

        arr[idx++] = bbox.max.x; arr[idx++] = bbox.min.y; arr[idx++] = 0;
        arr[idx++] = bbox.max.x; arr[idx++] = bbox.max.y; arr[idx++] = 0;

        this.gfxPositionBuffer.needsUpdate = true;
        this.gfxGridLines.geometry.setDrawRange(0, idx / 3);
    }

    /**
     * Updates the chart grid, including labels and colors.
     */
    public update(): void {
        this.updateLabels();
        this.updateColors();
    }

    /**
     * Sets the style for a label element.
     */
    public setLabelStyle(label: HTMLDivElement, labelType: 'horizontal-left' | 'horizontal-right' | 'vertical'): void {
        label.style.display = 'flex';
        label.style.alignItems = 'center';
        label.style.justifyContent = 'center';
        label.style.position = 'absolute';
        label.style.top = '0';
        label.style.left = '0';
        // Labels are moved via `transform` (compositor-only) instead of `top`/`left`
        // (layout-triggering) to avoid reflow every frame.
        label.style.willChange = 'transform';
        label.style.pointerEvents = 'none';
        label.style.whiteSpace = 'nowrap';
        label.style.height = '16px';
        label.style.width = '60px';
        label.style.verticalAlign = 'middle';
        label.style.fontSize = '12px';
        label.style.color = '#777';
        label.textContent = '';

        // Positioning label based on its type.
        if (labelType === 'horizontal-left') {
            label.style.marginTop = '-8px';
            label.style.justifyContent = 'flex-end';
            label.style.marginLeft = '-10px';
        } else if (labelType === 'horizontal-right') {
            label.style.marginTop = '-8px';
            label.style.justifyContent = 'flex-start';
            label.style.marginLeft = '10px';
        } else if (labelType === 'vertical') {
            label.style.justifyContent = 'center';
            label.style.marginTop = '14px';
            label.style.textAlign = 'center';
        }
    }

    /**
     * Sets the text for a horizontal line label at the specified index.
     * @param index - The index of the horizontal line label.
     * @param text - The text to set for the label.
     */
    public setHorizontalLineLabel(index: number, text: string): void {
        if (index < 0 || index >= this.labelsHorizontalLinesLeftDOM.childElementCount)
            return;

        const labelLeft = this.labelsHorizontalLinesLeftDOM.children[index] as HTMLDivElement;
        const labelRight = this.labelsHorizontalLinesRightDOM.children[index] as HTMLDivElement;

        labelLeft.textContent = text;
        labelRight.textContent = text;
    }

    /**
     * Sets the text for a vertical line label at the specified index.
     * @param index - The index of the vertical line label.
     * @param text - The text to set for the label.
     */
    public setVerticalLineLabel(index: number, text: string): void {
        if (index < 0 || index >= this.labelsVerticalLinesBottomDOM.childElementCount)
            return;

        const label = this.labelsVerticalLinesBottomDOM.children[index] as HTMLDivElement;

        label.textContent = text;
    }

    /**
     * Applies position, visibility, opacity and text to a label, skipping any DOM write
     * whose value hasn't changed since the last call. This is the main defense against
     * layout thrashing when many labels are refreshed every frame.
     */
    private applyLabelState(label: HTMLDivElement, x: number, y: number, opacity: number, visible: boolean, text?: string): void {
        let state = this.labelStateCache.get(label);

        if (!state) {
            state = { x: NaN, y: NaN, opacity: NaN, visible: !visible, text: '' };
            this.labelStateCache.set(label, state);
        }

        if (visible) {
            if (!state.visible) {
                label.style.display = 'flex';
                state.visible = true;
            }

            if (state.x !== x || state.y !== y) {
                label.style.transform = `translate3d(${x}px, ${y}px, 0)`;
                state.x = x;
                state.y = y;
            }
        } else if (state.visible) {
            label.style.display = 'none';
            state.visible = false;
        }

        if (state.opacity !== opacity) {
            label.style.opacity = `${opacity}`;
            state.opacity = opacity;
        }

        if (text !== undefined && state.text !== text) {
            label.innerHTML = text;
            state.text = text;
        }
    }
    private static escapeHtml(text: string): string {
        return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    /**
     * Formats a timestamp (in milliseconds) as "D Mon YYYY", e.g. "2 May 2024".
     */
    private static formatDate(timeMs: number): string {
        const date = new Date(timeMs - 60 * 60 * 1000);
        const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

        // Returning date and time.
        return `${date.getDate()} ${months[date.getMonth()]} ${date.getFullYear()}<br />${date.getHours()}:${date.getMinutes().toString().padStart(2, '0')}`;
    }

    /**
     * Computes the fade alpha for a grid line at the given distance from the nearest chart edge.
     */
    private computeEdgeFadeAlphaLines(distToEdge: number, fadeDistance: number): number {
        if (distToEdge <= 0.0001)
            return 1.0;

        return Math.max(0, Math.min(1.0, Math.pow(distToEdge / fadeDistance, 2)));
    }

    /**
     * Computes the fade alpha for a label at the given distance from the nearest chart edge.
     */
    private computeEdgeFadeAlphaLabels(distToEdge: number, fadeDistance: number): number {
        if (distToEdge <= 0.0001)
            return 0.0;

        return Math.max(0, Math.min(1.0, Math.pow(distToEdge / fadeDistance, 2)));
    } 

    /**
     * Formats the text of a horizontal grid line label for the given world-space Y coordinate.
     *
     * Price charts show the price at that level, using the symbol's precision. Charts without a
     * price indicator show the 0..100 indicator value instead.
     */
    private formatHorizontalLabel(worldY: number): string {
        if (this.pane.hasPriceSeries)
            return this.pane.worldYToValue(worldY).toFixed(this.pane.priceDigits);

        return this.pane.worldYToValue(worldY).toFixed(2);
    }

    /**
     * Updates the labels of the chart grid.
     */
    public updateLabels(): void {
        // Ensuring capacity for the horizontal line labels on the left and right side of the chart.
        for (let i = this.labelsHorizontalLinesLeftDOM.childElementCount; i <= this.pane.maxHorizontalLines; i++) {
            let labelLeft = document.createElement('div');
            let labelRight = document.createElement('div');
            this.setLabelStyle(labelLeft, 'horizontal-left');
            this.setLabelStyle(labelRight, 'horizontal-right');
            this.setHorizontalLineLabel(i, '10');
            this.labelsHorizontalLinesLeftDOM.appendChild(labelLeft);
            this.labelsHorizontalLinesRightDOM.appendChild(labelRight);            
        }

        // Removing excessive horizontal line labels on the left and right side of the chart.
        while (this.labelsHorizontalLinesLeftDOM.childElementCount > this.pane.maxHorizontalLines) {
            let label = this.labelsHorizontalLinesLeftDOM.lastChild;
            if (label && label.parentElement) {
                label.parentElement.removeChild(label);
            }

            label = this.labelsHorizontalLinesRightDOM.lastChild;
            if (label && label.parentElement) {
                label.parentElement.removeChild(label);
            }
        }

        // Ensuring capacity for the vertical line labels at the bottom of the chart.
        // One extra label covers the case where a line lands exactly on the right edge.
        const numVerticalLabels = this.chart.maxVerticalLines + 1;

        for (let i = this.labelsVerticalLinesBottomDOM.childElementCount; i < numVerticalLabels; i++) {
            const label = document.createElement('div');
            this.setLabelStyle(label, 'vertical');
            this.setVerticalLineLabel(i, '2 may 2027');
            this.labelsVerticalLinesBottomDOM.appendChild(label);
        }
        
        // Removing excessive vertical line labels at the bottom of the chart.
        while (this.labelsVerticalLinesBottomDOM.childElementCount > numVerticalLabels) {
            let label = this.labelsVerticalLinesBottomDOM.lastChild;
            if (label && label.parentElement) {
                label.parentElement.removeChild(label);
            }
        }

        // Ensuring capacity for the last-price labels of each price indicator.
        const numLastPriceLabels = this.pane.lastPriceLines.length;

        for (let i = this.labelsLastPriceDOM.childElementCount; i < numLastPriceLabels; i++) {
            const label = document.createElement('div');
            this.setLabelStyle(label, 'horizontal-right');
            label.style.pointerEvents = 'auto';
            label.style.cursor = 'default';
            label.style.width = 'auto';
            label.style.padding = '0 4px';
            label.style.background = '#000';
            this.labelsLastPriceDOM.appendChild(label);
        }

        // Removing excessive last-price labels.
        while (this.labelsLastPriceDOM.childElementCount > numLastPriceLabels) {
            const label = this.labelsLastPriceDOM.lastChild;
            if (label && label.parentElement) {
                label.parentElement.removeChild(label);
            }
        }

        // Adding labels' divs to the container.

        if (this.labelsHorizontalLinesLeftDOM.parentElement === null) {
            this.labelsDOM.appendChild(this.labelsHorizontalLinesLeftDOM);
        }

        if (this.labelsHorizontalLinesRightDOM.parentElement === null) {
            this.labelsDOM.appendChild(this.labelsHorizontalLinesRightDOM);
        }

        if (this.labelsVerticalLinesBottomDOM.parentElement === null) {
            this.labelsDOM.appendChild(this.labelsVerticalLinesBottomDOM);
        }

        if (this.labelsLastPriceDOM.parentElement === null) {
            this.labelsDOM.appendChild(this.labelsLastPriceDOM);
        }

        // Adding labels container to the document if it hasn't been added already.
        if (this.labelsDOM.parentElement === null) {
            this.labelsDOM.style.position = 'absolute';
            this.labelsDOM.style.top = '0';
            this.labelsDOM.style.left = '0';
            this.labelsDOM.style.width = '100%';
            this.labelsDOM.style.height = '100%';
            this.labelsDOM.style.pointerEvents = 'none';
            RendererRenderPass.Current!.renderer.container!.appendChild(this.labelsDOM);
        }

        const bbox = this.pane.getLocalBBox();

        const clientWidth = this.labelsDOM.clientWidth;
        const clientHeight = this.labelsDOM.clientHeight;

        // Using the same (unzoomed) line spacing and scroll remainder as layoutGridLines() so the
        // labels line up exactly with the rendered grid lines.
        const chartHeight = this.pane.height;
        const numLinesHorizontal = this.pane.maxHorizontalLines;
        const lineDistanceHorizontal = chartHeight / numLinesHorizontal;

        let shiftY = this.pane.scrollY % lineDistanceHorizontal;
        if (shiftY < 0)
            shiftY += lineDistanceHorizontal;

        // Bars are rendered offset by scrollY (see Chart.updateScroll()), so a line drawn at a given
        // world-space level currently shows whatever price is `scrollY` below its own price.
        // Reversing that offset (rather than deriving it from the on-screen, sliding `y`) is what
        // keeps a label's value fixed while it slides, only stepping once scrollY has advanced a
        // full line distance — i.e. exactly when a new line takes its place.
        const scrolledLevels = Math.floor(this.pane.scrollY / lineDistanceHorizontal + 1e-9);

        // Position horizontal labels on the left and right sides of the chart.
        for (let i = 0; i < numLinesHorizontal; i++) {
            const labelLeft = this.labelsHorizontalLinesLeftDOM.children[i] as HTMLDivElement;
            const labelRight = this.labelsHorizontalLinesRightDOM.children[i] as HTMLDivElement;

            const y = bbox.min.y + ((i * lineDistanceHorizontal + shiftY) % chartHeight);

            // Fade out the label as it approaches the top or bottom edge of the chart, same as the grid lines.
            const distToEdgeY = Math.min(y - bbox.min.y, bbox.max.y - y);

            const labelAlpha = this.computeEdgeFadeAlphaLabels(distToEdgeY, this.pane.initialHorizontalLineDistance);

            // The real price at this line's absolute level, fixed until scrolling overflows a full line distance.
            const price = this.formatHorizontalLabel(bbox.min.y + (i - scrolledLevels) * lineDistanceHorizontal);

            this._tempVector.set(bbox.min.x, y, 0);
            this._tempVector.applyMatrix4(this.matrixWorld);
            this._tempVector.project(RendererRenderPass.Current!.camera!.native);

            if (this._tempVector.z <= 1)
            {
                const screenX = (this._tempVector.x + 1) * 0.5 * clientWidth - 60;
                const screenY = (1 - this._tempVector.y) * 0.5 * clientHeight;

                this.applyLabelState(labelLeft, screenX, screenY, labelAlpha, true, price);
            }
            else {
                this.applyLabelState(labelLeft, 0, 0, labelAlpha, false, price);
            }

            this._tempVector.set(bbox.max.x, y, 0);
            this._tempVector.applyMatrix4(this.matrixWorld);
            this._tempVector.project(RendererRenderPass.Current!.camera!.native);

            if (this._tempVector.z <= 1)
            {
                const screenX = (this._tempVector.x + 1) * 0.5 * clientWidth;
                const screenY = (1 - this._tempVector.y) * 0.5 * clientHeight;

                this.applyLabelState(labelRight, screenX, screenY, labelAlpha, true, price);
            }
            else {
                this.applyLabelState(labelRight, 0, 0, labelAlpha, false, price);
            }
        }

        // Position vertical labels on the top and bottom sides of the chart.
        // Uses the exact same positions as layoutGridLines(), so labels always sit on their lines.
        // Every pane shows the time axis under itself, so each grid can be read on its own.
        const verticalLinePositions = this.getVerticalLinePositions();

        for (let i = 0; i < verticalLinePositions.length; i++) {
            const label = this.labelsVerticalLinesBottomDOM.children[i] as HTMLDivElement;

            if (!label)
                continue;

            const effectiveX = verticalLinePositions[i].x;

            // Fade out the label as it approaches the left or right edge of the chart, same as the grid lines.
            const distToEdgeX = Math.min(effectiveX - bbox.min.x, bbox.max.x - effectiveX);
            const labelAlpha = this.computeEdgeFadeAlphaLabels(distToEdgeX, this.chart.initialVerticalLineDistance);

            const dateText = ChartGrid.formatDate(verticalLinePositions[i].timeMs);

            this._tempVector.set(effectiveX, bbox.min.y, 0);
            this._tempVector.applyMatrix4(this.matrixWorld);
            this._tempVector.project(RendererRenderPass.Current!.camera!.native);

            if (this._tempVector.z <= 1)
            {
                const screenX = (this._tempVector.x + 1) * 0.5 * clientWidth - 30;
                const screenY = (1 - this._tempVector.y) * 0.5 * clientHeight;

                this.applyLabelState(label, screenX, screenY, labelAlpha, true, dateText);
            }
            else {
                this.applyLabelState(label, 0, 0, labelAlpha, false, dateText);
            }
        }

        // Labels without a line this frame would otherwise keep their stale position and opacity.
        for (let i = verticalLinePositions.length; i < this.labelsVerticalLinesBottomDOM.childElementCount; i++) {
            this.applyLabelState(this.labelsVerticalLinesBottomDOM.children[i] as HTMLDivElement, 0, 0, 0, false);
        }

        this.updateLastPriceLabels(bbox, clientWidth, clientHeight);
    }

    /**
     * Removes the DOM labels and tooltip owned by the grid. Must be called when the chart leaves the scene.
     */
    public dispose(): void {
        this.labelsDOM.remove();
        this.domLastPriceHover.remove();
        document.removeEventListener('mousemove', this.positionLastPriceHover);
        this.lastPriceHoverAttached = false;
        this.lastPriceLabelHovered = false;

        this.gfxGridLines.geometry.dispose();

        const material = this.gfxGridLines.material;
        if (Array.isArray(material))
            material.forEach(item => item.dispose());
        else
            material.dispose();
    }

    /**
     * Positions the last-price labels of each price indicator on the right side of the chart and
     * wires up their hover tooltip.
     */
    private updateLastPriceLabels(bbox: Gfx.Box3, clientWidth: number, clientHeight: number): void {
        const lastPriceLines = this.pane.lastPriceLines;

        // The tooltip is only attached once, and only when there is something to hover.
        if (lastPriceLines.length > 0 && !this.lastPriceHoverAttached) {
            this.domLastPriceHover.classList.add('chart-tooltip');
            this.domLastPriceHover.style.display = 'none';
            document.body.appendChild(this.domLastPriceHover);
            document.addEventListener('mousemove', this.positionLastPriceHover);
            this.lastPriceHoverAttached = true;
        }

        for (let i = 0; i < lastPriceLines.length; i++) {
            const label = this.labelsLastPriceDOM.children[i] as HTMLDivElement | undefined;

            if (!label)
                continue;

            const line = lastPriceLines[i];

            // The label follows the line, which includes the vertical scroll.
            this._tempVector.set(bbox.max.x, line.worldY, 0);
            this._tempVector.applyMatrix4(this.matrixWorld);
            this._tempVector.project(RendererRenderPass.Current!.camera!.native);

            const visible = this._tempVector.z <= 1 && line.worldY >= bbox.min.y && line.worldY <= bbox.max.y;
            const colorCss = `#${line.color.toString(16).padStart(6, '0')}`;
            const text = `<span style="color:${colorCss}">${ChartGrid.escapeHtml(this.chart.getIndicatorDisplayName(line))}</span>&nbsp;${line.value.toFixed(this.pane.priceDigits)}`;

            if (visible) {
                const screenX = (this._tempVector.x + 1) * 0.5 * clientWidth;
                const screenY = (1 - this._tempVector.y) * 0.5 * clientHeight;

                // The label fades together with its line, so a dimmed indicator's label does not
                // stay fully opaque while its line fades away.
                this.applyLabelState(label, screenX, screenY, line.dimFactor, true, text);
            }
            else {
                this.applyLabelState(label, 0, 0, 0, false, text);
            }

            // Color the label like its indicator so it can be told apart from the grid labels.
            if (label.dataset.color !== colorCss) {
                label.style.color = colorCss;
                label.dataset.color = colorCss;
            }

            // The handler is installed once per label and resolves the line by index at hover time,
            // so it always shows the current value instead of a stale closure.
            if (label.dataset.hoverBound !== '1') {
                label.dataset.hoverBound = '1';

                label.addEventListener('mouseenter', (event: MouseEvent) => {
                    this.lastPriceLabelHovered = true;
                    this.updateLastPriceHoverContent(event.clientY);
                });

                label.addEventListener('mouseleave', () => {
                    this.lastPriceLabelHovered = false;
                    this.domLastPriceHover.style.display = 'none';
                });
            }

            label.dataset.lineIndex = String(i);
        }

        if (lastPriceLines.length === 0 && this.lastPriceHoverAttached)
            this.domLastPriceHover.style.display = 'none';
    }

    /**
     * Updates the colors of the chart grid lines.
     */
    public updateColors(): void {
        if (!this.gfxPositionBuffer || !this.gfxColorBuffer)
            return;

        const bbox          = this.pane.getLocalBBox();
        const fadeDistanceV = this.chart.initialVerticalLineDistance;
        const fadeDistanceH = this.pane.initialHorizontalLineDistance;
        const drawCount     = this.gfxGridLines.geometry.drawRange.count;
        const vertexCount   = this.gfxGridLines.geometry.drawRange.start + drawCount;

        const pos = this.gfxPositionBuffer.array as Float32Array;
        const col = this.gfxColorBuffer.array as Float32Array;

        // Base line color: 0x202020.
        const r = 0x08 / 0xff;
        const g = 0x08 / 0xff;
        const b = 0x08 / 0xff;

        for (let vi = 0; vi < vertexCount - 1; vi += 2) {
            const x0 = pos[vi * 3];
            const y0 = pos[vi * 3 + 1];
            const x1 = pos[(vi + 1) * 3];
            const y1 = pos[(vi + 1) * 3 + 1];

            let alpha = 1.0;

            // Both axes are evaluated independently so lines that share both x and y
            // (side horizontal lines running in z) get y-fading even when on the x boundary.
            if (Math.abs(x0 - x1) < 0.0001) {
                const distToEdge = Math.min(x0 - bbox.min.x, bbox.max.x - x0);
                alpha = Math.min(alpha, this.computeEdgeFadeAlphaLines(distToEdge, fadeDistanceV));
            }

            if (Math.abs(y0 - y1) < 0.0001) {
                const distToEdge = Math.min(y0 - bbox.min.y, bbox.max.y - y0);
                alpha = Math.min(alpha, this.computeEdgeFadeAlphaLines(distToEdge, fadeDistanceH));
            }

            col[vi * 4]     = r; col[vi * 4 + 1]     = g; col[vi * 4 + 2]     = b; col[vi * 4 + 3]     = alpha;
            col[(vi+1) * 4] = r; col[(vi+1) * 4 + 1] = g; col[(vi+1) * 4 + 2] = b; col[(vi+1) * 4 + 3] = alpha;
        }

        // Last-price lines are drawn after the horizontal and vertical grid lines. They use the
        // indicator's own color and are never faded, so they stay readable at the chart edges.
        const lastPriceLines = this.pane.lastPriceLines;
        const lastPriceStartVertex = (this.pane.maxHorizontalLines + this.getVerticalLinePositions().length) * 2;

        for (let i = 0; i < lastPriceLines.length; i++) {
            const vi = lastPriceStartVertex + i * 2;

            if (vi + 1 >= vertexCount)
                break;

            const color = lastPriceLines[i].color;

            const lr = ((color >> 16) & 0xff) / 0xff;
            const lg = ((color >> 8) & 0xff) / 0xff;
            const lb = (color & 0xff) / 0xff;
            // Dimmed together with the series it belongs to, so hovering another indicator's
            // settings fades this line as well.
            const la = lastPriceLines[i].dimFactor;

            col[vi * 4]     = lr; col[vi * 4 + 1]     = lg; col[vi * 4 + 2]     = lb; col[vi * 4 + 3]     = la;
            col[(vi+1) * 4] = lr; col[(vi+1) * 4 + 1] = lg; col[(vi+1) * 4 + 2] = lb; col[(vi+1) * 4 + 3] = la;
        }

        this.gfxColorBuffer.needsUpdate = true;
    }

    /**
     * @inheritDoc
     */
    public override updateMatrixWorld(force?: boolean): void {
        super.updateMatrixWorld(force);

        if (Renderer.frameId === this.lastUpdatedFrameId)
            return;

        this.lastUpdatedFrameId = Renderer.frameId;

        this.layoutGridLines();
        this.updateColors();
        this.updateLabels();
    }
}