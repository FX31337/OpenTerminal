import * as Gfx from 'three';
import { Chart } from './Chart';
import { ChartGrid } from './ChartGrid';
import { Button3D } from './Button3D';
import { Label3D } from './Label3D';
import { type Series } from './Series';

/**
 * A horizontal line marking the last value of a single price indicator.
 */
export interface ChartLastPriceLine {
    /** The series the value comes from. */
    series: Series;
    /** Name of the indicator. */
    name: string;
    /** Front-end UUID of the indicator the series belongs to. */
    uid: string;
    /** Title of the value the line marks (e.g. "Close" for OHLC), or an empty string. */
    valueTitle: string;
    /** The last value (the close price for OHLC indicators). */
    value: number;
    /** World-space Y coordinate of the line inside the chart. */
    worldY: number;
    /** Line color as 0xRRGGBB. */
    color: number;
    /**
     * How strongly the line is dimmed, 0..1. Mirrors `Series.dimFactor`, so the line fades together
     * with the series it belongs to.
     */
    dimFactor: number;
}

/**
 * One vertically stacked grid of a chart.
 *
 * A chart is made of one or more panes laid out from top to bottom. The first pane holds the
 * price indicators and is the one the vertical scroll applies to; every further pane holds
 * indicators that use another value range (e.g. RSI or MACD) and gets its own value window, so
 * they are never squeezed into the price axis.
 *
 * A pane owns its `ChartGrid` (the lines and labels) and the list of series drawn in it. The
 * series themselves stay children of the `Chart`, so all of them share the chart's horizontal
 * layout, zoom and scroll; a series is only offset vertically by its pane's `offsetY`.
 *
 * All coordinates are chart-local: `offsetY` is measured from the bottom of the chart, and the
 * pane's own vertical extent is `offsetY .. offsetY + height`.
 */
export class ChartPane
{
    /** Unique identifier of the pane. It is persisted in the roaming state. */
    public uuid: string;

    /** The chart the pane belongs to. */
    public chart: Chart;

    /** The grid (lines and labels) of the pane. */
    public grid: ChartGrid;

    /** Series drawn in this pane. */
    public series: Series[] = [];

    /** Vertical position of the pane in the chart, 0 = topmost. */
    public index: number = 0;

    /** Height of the pane in world units. */
    public height: number = 1.0;

    /** Chart-local Y coordinate of the pane's bottom edge. */
    public offsetY: number = 0;

    /** Number of horizontal grid lines drawn in the pane. */
    public maxHorizontalLines: number = 20;

    /** Lowest price of the pane's price window. Only meaningful when `hasPriceSeries`. */
    public priceMin: number = 0;

    /** Highest price of the pane's price window. Only meaningful when `hasPriceSeries`. */
    public priceMax: number = 100;

    /** Price difference between two adjacent horizontal lines. */
    public priceStep: number = 0;

    /** Number of decimal digits used to display prices in this pane. */
    public priceDigits: number = 5;

    /** Lowest value of the pane's non-price window. */
    public valueMin: number = 0;

    /** Highest value of the pane's non-price window. */
    public valueMax: number = 100;

    /** Whether at least one series of the pane holds prices. */
    public hasPriceSeries: boolean = false;

    /** Whether this is the bottom-most pane, i.e. the one that shows the time labels. */
    public isLast: boolean = false;

    /** Whether the pane is currently highlighted as a drop target. */
    public highlighted: boolean = false;

    /**
     * Current vertical scroll of the pane, in world units.
     *
     * Every pane scrolls on its own, so dragging inside one grid never moves the others.
     */
    public scrollY: number = 0;

    /**
     * Target vertical scroll of the pane. `Chart.updateScroll()` interpolates `scrollY` towards it.
     */
    public targetScrollY: number = 0;

    /**
     * Button that removes the pane, drawn above the pane's top-right corner.
     *
     * Every grid can be removed, but a chart always needs at least one, so the button is hidden
     * while the pane is the only one left.
     */
    public closeButton: Button3D;

    /**
     * Button that adds a new grid under the chart, drawn under the bottom-most pane.
     *
     * Only the bottom-most pane owns one, so the button appears exactly once per chart.
     */
    public addGridButton: Button3D;

    /**
     * Quad drawn over the pane while an indicator is dragged over it.
     *
     * It is a real 3D object, so the drop highlight follows the camera together with the grid
     * instead of being a flat DOM rectangle on top of the canvas.
     */
    public dropHighlight: Gfx.Mesh;

    /** Material of `dropHighlight`. */
    private dropHighlightMaterial: Gfx.MeshBasicMaterial;

    /**
     * Outline drawn around the pane while the user hovers one of the indicators bound to it.
     *
     * It is a real 3D object, so it follows the camera together with the grid instead of being a
     * flat DOM rectangle on top of the canvas.
     */
    public outline: Gfx.LineLoop;

    /** Material of `outline`. */
    private outlineMaterial: Gfx.LineBasicMaterial;

    /**
     * Names of the indicators drawn in this pane, shown above its top-left corner.
     *
     * The label is a real 3D object, so it follows the camera together with the grid instead of
     * being a flat DOM element on top of the canvas.
     */
    public titleLabel: Label3D;

    /**
     * Invisible pickable quad covering the title area above the grid.
     *
     * Dragging it detaches the pane from the stack so it can be moved freely in the scene, and
     * dropping it near the stack attaches it again. The material is fully transparent instead of
     * `visible = false`, because an invisible object is skipped by the raycaster.
     */
    public dragHandle: Gfx.Mesh;

    /** Material of `dragHandle`. */
    private dragHandleMaterial: Gfx.MeshBasicMaterial;

    /**
     * Outline drawn around the drag handle while the pointer is over it.
     *
     * The handle itself is invisible, so this is what tells the user the title strip can be grabbed
     * to move the grid.
     */
    public dragHandleOutline: Gfx.LineLoop;

    /** Material of `dragHandleOutline`. */
    private dragHandleOutlineMaterial: Gfx.LineBasicMaterial;

    /**
     * Whether the pane is detached from the vertical stack.
     *
     * A detached pane is not laid out with the others: it keeps the position the user dragged it
     * to, and the remaining panes close the gap it left behind.
     */
    public detached: boolean = false;

    /** Chart-local X offset of a detached pane. Ignored while the pane is stacked. */
    public detachedX: number = 0;

    /** Chart-local Y of the bottom edge of a detached pane. Ignored while the pane is stacked. */
    public detachedY: number = 0;

    /**
     * Constructor.
     *
     * @param chart The chart the pane belongs to.
     * @param uuid Persistent identifier of the pane.
     */
    public constructor(chart: Chart, uuid: string) {
        this.chart = chart;
        this.uuid = uuid;
        this.maxHorizontalLines = chart.maxHorizontalLines;
        this.grid = new ChartGrid(chart, this);

        this.closeButton = new Button3D({
            // The bundled typeface has no `×` glyph, so an ASCII `X` is used instead — otherwise
            // `TextGeometry` renders a missing-glyph box.
            label: 'X',
            title: 'Remove this grid',
            width: 0.07,
            height: 0.07,
            onClick: () => {
                // The app is only told about a removal that actually happened, so the last
                // remaining grid cannot be dropped from the roaming state by accident.
                if (chart.removePane(this.uuid))
                    chart.onPaneRemoved?.(this.uuid);
            },
        });

        this.addGridButton = new Button3D({
            label: '+ Add grid',
            title: 'Add a grid below',
            width: 0.3,
            height: 0.08,
            onClick: () => {
                const uuid = crypto.randomUUID();

                chart.addPane(uuid);
                chart.onPaneAdded?.(uuid);
            },
        });

        this.dropHighlightMaterial = new Gfx.MeshBasicMaterial({
            color: 0x4caf50,
            transparent: true,
            opacity: 0.12,
            depthTest: false,
            depthWrite: false,
            side: Gfx.DoubleSide,
        });

        this.dropHighlight = new Gfx.Mesh(new Gfx.PlaneGeometry(1, 1), this.dropHighlightMaterial);
        this.dropHighlight.renderOrder = 999;
        this.dropHighlight.frustumCulled = false;
        this.dropHighlight.visible = false;

        this.outlineMaterial = new Gfx.LineBasicMaterial({
            color: 0x4caf50,
            transparent: true,
            opacity: 0.9,
            depthTest: false,
            depthWrite: false,
        });

        // A unit square, scaled to the pane by `layoutControls()`. A `LineLoop` closes the shape
        // automatically, so all four edges are drawn — `LineSegments` would pair the points up and
        // only draw the bottom and top edges.
        this.outline = new Gfx.LineLoop(
            new Gfx.BufferGeometry().setFromPoints([
                new Gfx.Vector3(-0.5, -0.5, 0),
                new Gfx.Vector3(0.5, -0.5, 0),
                new Gfx.Vector3(0.5, 0.5, 0),
                new Gfx.Vector3(-0.5, 0.5, 0),
            ]),
            this.outlineMaterial
        );
        this.outline.renderOrder = 999;
        this.outline.frustumCulled = false;
        this.outline.visible = false;

        this.titleLabel = new Label3D({
            lines: [],
            color: 0x999999,
            lineHeight: 0.032,
            align: 'left',
            // The indicator names are listed in a single row above the grid, so they take as little
            // vertical space as possible.
            direction: 'horizontal',
            separator: '   ',
        });

        this.dragHandleMaterial = new Gfx.MeshBasicMaterial({
            transparent: true,
            opacity: 0,
            depthTest: false,
            depthWrite: false,
            side: Gfx.DoubleSide,
        });

        this.dragHandle = new Gfx.Mesh(new Gfx.PlaneGeometry(1, 1), this.dragHandleMaterial);
        this.dragHandle.renderOrder = 998;
        this.dragHandle.frustumCulled = false;
        // Lets a picked mesh be resolved back to its pane.
        this.dragHandle.userData.pane = this;

        this.dragHandleOutlineMaterial = new Gfx.LineBasicMaterial({
            color: 0x4caf50,
            transparent: true,
            opacity: 0.9,
            depthTest: false,
            depthWrite: false,
        });

        // A unit square, scaled to the handle by `layoutControls()`. A `LineLoop` closes the shape
        // automatically, so all four edges are drawn.
        this.dragHandleOutline = new Gfx.LineLoop(
            new Gfx.BufferGeometry().setFromPoints([
                new Gfx.Vector3(-0.5, -0.5, 0),
                new Gfx.Vector3(0.5, -0.5, 0),
                new Gfx.Vector3(0.5, 0.5, 0),
                new Gfx.Vector3(-0.5, 0.5, 0),
            ]),
            this.dragHandleOutlineMaterial
        );
        this.dragHandleOutline.renderOrder = 999;
        this.dragHandleOutline.frustumCulled = false;
        this.dragHandleOutline.visible = false;

        this.grid.add(this.dropHighlight);
        this.grid.add(this.outline);
        this.grid.add(this.titleLabel);
        this.grid.add(this.dragHandle);
        this.grid.add(this.dragHandleOutline);
        this.grid.add(this.closeButton);
        this.grid.add(this.addGridButton);
    }

    /** Whether the pane maps its values onto a price axis. */
    public get isPricePane(): boolean {
        return this.hasPriceSeries;
    }

    /**
     * Chart-local Y of the pane's bottom edge, wherever the pane currently is.
     *
     * A stacked pane follows the stack layout (`offsetY`), a detached one keeps the position the
     * user dragged it to (`detachedY`). The series are positioned from this, so they follow the
     * grid when it is dragged out of the stack.
     */
    public get gridY(): number {
        return this.detached ? this.detachedY : this.offsetY;
    }

    /** Current vertical distance between horizontal grid lines. */
    public get horizontalLineDistance(): number {
        return this.height / this.maxHorizontalLines;
    }

    /** The initial (zoom x1) vertical distance between grid lines. */
    public get initialHorizontalLineDistance(): number {
        return this.height / this.maxHorizontalLines;
    }

    /**
     * Whether the pane can be scrolled vertically.
     *
     * Only a pane that maps its values onto a price axis has something to scroll through; a range
     * pane keeps a fixed window, so its values never leave the pane.
     */
    public get canScrollVertically(): boolean {
        return this.hasPriceSeries;
    }

    /**
     * Scrolls the pane vertically.
     *
     * @param y The target vertical scroll position.
     * @param snap When true the scroll jumps to the target immediately instead of being
     * interpolated towards it.
     */
    public scrollTo(y: number, snap: boolean = false): void {
        this.targetScrollY = this.canScrollVertically ? y : 0;

        if (snap)
            this.scrollY = this.targetScrollY;
    }

    /** Width of the chart in world units, shared by every pane. */
    public get width(): number {
        return this.chart.numInitialBars * (this.chart.barWidth + this.chart.barSpacing);
    }

    /**
     * The pane's bounding box in pane-local space, i.e. `y` spans `0 .. height`.
     *
     * The grid works in this space and is positioned at `offsetY` by its own transform.
     */
    public getLocalBBox(): Gfx.Box3 {
        const halfWidth = this.width / 2;

        return new Gfx.Box3(
            new Gfx.Vector3(-halfWidth, 0, 0),
            new Gfx.Vector3(halfWidth, this.height, 0)
        );
    }

    /**
     * The pane's bounding box in chart-local space, i.e. `y` spans `gridY .. gridY + height`.
     *
     * Series are children of the chart and are offset by `gridY`, so they compare their positions
     * against this box. `gridY` is used rather than `offsetY` because a detached pane keeps the
     * position the user dragged it to — fading against the stacked position would make its series
     * disappear as soon as the grid is moved.
     *
     * A detached pane can also be moved horizontally, so the box follows its X offset as well.
     */
    public getBBox(): Gfx.Box3 {
        const halfWidth = this.width / 2;
        const bottom = this.gridY;
        const centerX = this.detached ? this.detachedX : 0;

        return new Gfx.Box3(
            new Gfx.Vector3(centerX - halfWidth, bottom, 0),
            new Gfx.Vector3(centerX + halfWidth, bottom + this.height, 0)
        );
    }

    /**
     * Converts a value into a pane-local Y coordinate, i.e. `0` is the bottom of the pane.
     *
     * @param value The raw indicator value.
     * @param isPrice Whether the value belongs to a price series. A pane can hold both kinds at
     * once (e.g. OHLC and RSI on the same grid), and each kind has to be mapped through its own
     * window — mapping a 0..100 oscillator through the price window would put it far outside the
     * pane, where the edge fade hides it completely.
     */
    public valueToWorldY(value: number, isPrice: boolean = this.hasPriceSeries): number {
        if (isPrice) {
            if (this.priceMax <= this.priceMin)
                return 0;

            return (value - this.priceMin) / (this.priceMax - this.priceMin) * this.height;
        }

        const range = this.valueMax - this.valueMin;

        if (!Number.isFinite(range) || range <= 0)
            return 0;

        return (value - this.valueMin) / range * this.height;
    }

    /**
     * Converts a pane-local Y coordinate back into a value.
     *
     * @param worldY Pane-local Y coordinate.
     * @param isPrice Whether the value belongs to a price series.
     */
    public worldYToValue(worldY: number, isPrice: boolean = this.hasPriceSeries): number {
        if (isPrice) {
            if (this.priceMax <= this.priceMin)
                return 0;

            return this.priceMin + (worldY / this.height) * (this.priceMax - this.priceMin);
        }

        return this.valueMin + (worldY / this.height) * (this.valueMax - this.valueMin);
    }

    /**
     * Returns one entry per price indicator of this pane that has a single value or four values
     * (OHLC).
     *
     * The value used is the indicator's last value — the close price for OHLC indicators. Price
     * indicators with any other number of values are skipped, as their last value cannot be
     * interpreted as a price.
     */
    public get lastPriceLines(): ChartLastPriceLine[] {
        const result: ChartLastPriceLine[] = [];

        for (const series of this.series) {
            if (!series.isPriceSeries)
                continue;

            // Hidden indicators must not contribute a last-price line.
            if (!series.visible)
                continue;

            const values = series.lastValues;

            // Only single-value and OHLC indicators have a meaningful last price.
            if (values.length !== 1 && values.length !== 4)
                continue;

            // For OHLC indicators the last value is the close price.
            const valueIndex = values.length === 4 ? 3 : 0;
            const value = values[valueIndex];

            if (!Number.isFinite(value))
                continue;

            const info = series.data?.indicator_info;

            result.push({
                series,
                name: info?.name ?? '',
                uid: info?.uid ?? '',
                valueTitle: Chart.getValueTitles(info?.name)[valueIndex] ?? '',
                value,
                // The grid draws in pane-local space, so the line is expressed there as well.
                // Price series are shifted by scrollY, so their last-price line must follow.
                worldY: this.valueToWorldY(value) + this.scrollY,
                // Use the color the value is actually drawn with, so the line matches the chart.
                color: series.getValueChannelColorNumber(valueIndex),
                dimFactor: series.dimFactor,
            });
        }

        return result;
    }

    /**
     * Recomputes the pane's value window from the data of its series.
     *
     * A pane that holds at least one price series maps its values onto a price window, computed
     * exactly like the chart-wide price window used to be. A pane without price series maps its
     * values onto a range window: data that fits 0..100 keeps the conventional oscillator scale,
     * anything else (e.g. WPR's -100..0) gets its own min/max window so it is never drawn outside
     * of the pane.
     */
    public recalculateValueWindow(): void {
        this.hasPriceSeries = false;
        this.priceMin = 0;
        this.priceMax = 100;
        this.priceStep = 0;

        let priceMin: number | null = null;
        let priceMax: number | null = null;
        let reportedDigits: number | null = null;
        let valueMin: number | null = null;
        let valueMax: number | null = null;

        for (const series of this.series) {
            const info = series.data?.indicator_info;
            const isPrice = Chart.isPriceValueRange(info?.value_range);

            if (isPrice) {
                this.hasPriceSeries = true;

                // The first price indicator defines the precision of every price in the pane.
                if (reportedDigits === null && Number.isInteger(info?.symbol_digits) && info!.symbol_digits > 0)
                    reportedDigits = info!.symbol_digits;
            }

            for (const entry of series.data?.values ?? []) {
                for (const value of Chart.entryValues(entry)) {
                    if (!Number.isFinite(value))
                        continue;

                    if (isPrice) {
                        if (priceMin === null || value < priceMin)
                            priceMin = value;

                        if (priceMax === null || value > priceMax)
                            priceMax = value;
                    }
                    else {
                        if (valueMin === null || value < valueMin)
                            valueMin = value;

                        if (valueMax === null || value > valueMax)
                            valueMax = value;
                    }
                }
            }
        }

        if (this.hasPriceSeries) {
            this.recalculatePriceWindow(priceMin, priceMax, reportedDigits);
            return;
        }

        // No price series: keep the conventional 0..100 scale when the data fits it, otherwise
        // derive a window from the data so nothing is mapped outside of the pane.
        if (valueMin === null || valueMax === null || (valueMin >= 0 && valueMax <= 100)) {
            this.valueMin = 0;
            this.valueMax = 100;
            return;
        }

        const padding = (valueMax - valueMin) * 0.05 || 1;

        this.valueMin = valueMin - padding;
        this.valueMax = valueMax + padding;
    }

    /**
     * Computes the price window of a pane that holds price series.
     *
     * The window always spans exactly `maxHorizontalLines` steps, so every horizontal line has the
     * same price difference to its neighbours. The step is derived from the price range divided by
     * the number of lines and then rounded up to the symbol's precision.
     */
    private recalculatePriceWindow(min: number | null, max: number | null, reportedDigits: number | null): void {
        if (min === null || max === null)
            return;

        // Fall back to a magnitude-based guess when the indicator reports no usable precision.
        const digits = reportedDigits ?? Chart.inferPriceDigits(Math.max(Math.abs(min), Math.abs(max)));

        this.priceDigits = digits;

        // All arithmetic is done in integer points (1 point = 10^-digits) to avoid float noise.
        const unit = Math.pow(10, digits);
        const numLines = this.maxHorizontalLines;

        const upperPts = Math.ceil(max * unit - 1e-6);
        const lowerPts = Math.floor(min * unit + 1e-6);

        // Lines are anchored at the whole-unit price below the data (e.g. 1.00000), so steps such as
        // 15 points give 1.00015, 1.00030, ...
        const anchorPts = Math.floor(lowerPts / unit) * unit;

        const diffPts = Math.max(upperPts - lowerPts, numLines);

        let step = 1;
        let alignedLowerPts = lowerPts;

        // Smallest human-friendly step that keeps the whole data range inside the window.
        for (const candidate of Chart.niceStepsInPoints(Math.ceil(diffPts / numLines))) {
            const lowerAligned = anchorPts + Math.floor((lowerPts - anchorPts) / candidate) * candidate;

            step = candidate;
            alignedLowerPts = lowerAligned;

            if (lowerAligned + candidate * numLines >= upperPts)
                break;
        }

        this.priceStep = step / unit;
        this.priceMin = alignedLowerPts / unit;
        this.priceMax = (alignedLowerPts + step * numLines) / unit;
    }

    /**
     * Positions the pane's 3D controls and sizes the drop highlight.
     *
     * The buttons are children of the pane's grid, so they are expressed in pane-local coordinates
     * and follow the grid when the camera moves. The close button sits just above the pane's
     * top-right corner, and the "Add grid" button just under the bottom-most pane.
     */
    public layoutControls(): void {
        const halfWidth = this.width / 2;
        const buttonHeight = this.closeButton.height;

        // Close button: above the top-right corner, so it never covers the grid itself. Every grid
        // can be removed, but a chart always needs at least one, so the button is hidden while the
        // pane is the only one left.
        this.closeButton.position.set(halfWidth - this.closeButton.width / 2, this.height + buttonHeight * 0.9, 0);
        this.closeButton.visible = this.chart.panes.length > 1;

        // "Add grid" button: under the bottom-most pane and below the time labels it draws, so the
        // two never overlap.
        this.addGridButton.position.set(halfWidth - this.addGridButton.width / 2, -buttonHeight * 4.5, 0);
        this.addGridButton.visible = this.isLast;

        // Drop highlight covers the whole pane.
        this.dropHighlight.position.set(0, this.height / 2, 0);
        this.dropHighlight.scale.set(this.width, this.height, 1);

        // The outline traces the pane's border, slightly inset so it is not hidden by the grid's
        // own border lines.
        this.outline.position.set(0, this.height / 2, 0);
        this.outline.scale.set(this.width, this.height, 1);

        // The drag handle covers the whole title strip: from the left edge of the grid to just left
        // of the close button, and from the top of the grid up to the top of the title text.
        const handleHeight = buttonHeight * 1.8;
        const handleWidth = this.width - this.closeButton.width * 1.2;
        const handleCenterY = this.height + handleHeight / 2;

        this.dragHandle.scale.set(handleWidth, handleHeight, 1);
        this.dragHandle.position.set(-halfWidth + handleWidth / 2, handleCenterY, 0);

        // The outline traces the handle exactly, so it shows the area that can be grabbed.
        this.dragHandleOutline.scale.set(handleWidth, handleHeight, 1);
        this.dragHandleOutline.position.copy(this.dragHandle.position);

        // The indicator names sit inside the title strip, inset from its left edge and centered
        // vertically. `Label3D` anchors the first line's top edge at its origin, so the origin is
        // raised by half a line to center the text.
        const titlePadding = handleHeight * 0.35;

        this.titleLabel.position.set(
            -halfWidth + titlePadding,
            handleCenterY + this.titleLabel.lineHeight / 2,
            0
        );
    }

    /**
     * Shows or hides the outline that marks the title strip as grabbable.
     */
    public setDragHandleHovered(hovered: boolean): void {
        this.dragHandleOutline.visible = hovered;
    }

    /**
     * Detaches the pane from the vertical stack, keeping it where it currently is.
     *
     * The pane stops taking part in the stack layout, so the remaining panes close the gap it left
     * behind and the pane can be moved freely in the scene.
     */
    public detach(): void {
        if (this.detached)
            return;

        this.detached = true;
        this.detachedX = 0;
        this.detachedY = this.offsetY;
    }

    /**
     * Attaches the pane back into the vertical stack.
     */
    public attach(): void {
        this.detached = false;
    }

    /**
     * Rebuilds the label listing the indicators drawn in this pane.
     *
     * The names come from the chart, which resolves the user-given name of each indicator, so the
     * label always matches what the configuration panel shows.
     */
    public refreshTitle(): void {
        const lines: string[] = [];

        for (const series of this.series) {
            const info = series.data?.indicator_info;
            const name = this.chart.getIndicatorDisplayName(info);

            if (!name)
                continue;

            // Indicators of the same type share their name, so duplicates are collapsed.
            if (!lines.includes(name))
                lines.push(name);
        }

        this.titleLabel.setLines(lines);
    }

    /**
     * Shows or hides the outline that marks the pane as the one an indicator is bound to.
     */
    public setOutlined(outlined: boolean): void {
        this.outline.visible = outlined;
    }

    /**
     * Shows or hides the drop highlight of the pane.
     */
    public setHighlighted(highlighted: boolean): void {
        if (this.highlighted === highlighted)
            return;

        this.highlighted = highlighted;
        this.dropHighlight.visible = highlighted;
    }

    /**
     * Releases the DOM elements and GPU resources the pane owns.
     */
    public dispose(): void {
        this.grid.dispose();

        this.closeButton.dispose();
        this.addGridButton.dispose();
        this.titleLabel.dispose();
        this.dropHighlight.geometry.dispose();
        this.dropHighlightMaterial.dispose();
        this.outline.geometry.dispose();
        this.outlineMaterial.dispose();
        this.dragHandle.geometry.dispose();
        this.dragHandleMaterial.dispose();
        this.dragHandleOutline.geometry.dispose();
        this.dragHandleOutlineMaterial.dispose();
    }
}
