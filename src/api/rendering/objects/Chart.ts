import * as Gfx from 'three';
import { Series } from './Series';
import { type ChartGrid } from './ChartGrid';
import { ChartPane, type ChartLastPriceLine } from './ChartPane';
import { Renderer } from './../Renderer';
import { AppStaticSettings } from '../../data/AppStaticSettings';
import { type TesterValuesColumns } from 'fx31337-wasm/lib/types/TesterValuesColumns';
import { type TesterIndicatorInfo } from 'fx31337-wasm/lib/types/TesterIndicatorInfo';
import { type IndicatorDataEntry } from 'fx31337-wasm/lib/types/IndicatorDataEntry';
import { ENUM_IDATA_VALUE_RANGE } from 'fx31337-wasm/lib/types/enums/ENUM_IDATA_VALUE_RANGE';

export type { ChartLastPriceLine } from './ChartPane';

/**
 * Where an indicator dragged over the chart would be dropped.
 *
 * `pane` moves the indicator into an existing grid, `insert` creates a new grid at the given
 * position of the stack and moves the indicator into it.
 */
export type ChartIndicatorDropTarget =
    | { kind: 'pane'; pane: ChartPane }
    | { kind: 'insert'; index: number };

export class Chart extends Gfx.Object3D
{
    /**
     * Unique identifier for the chart. It's not the id of the Object3D as we need the id to be persistent across sessions.
     */
    public uuid: string = crypto.randomUUID();

    /**
     * Data for each of the series in the chart. Note that there can be timestep-based data and non-timestep-based data (e.g., for Renko series).
     */
    public data: TesterValuesColumns[] | null = null;

    /**
     * List of series to be displayed in the chart.
     */
    public series: Series[] = [];

    /**
     * The vertically stacked panes (grids) of the chart, topmost first.
     *
     * The price pane holds the price indicators. Every further pane holds indicators that use a
     * different value range (e.g. RSI or MACD), so they get their own value window instead of
     * being squeezed into the price axis.
     */
    public panes: ChartPane[] = [];

    /**
     * The pane that holds the price indicators.
     *
     * It is the pane the chart was created with, but it can be removed like any other grid — the
     * remaining grid that holds price indicators takes over its role. Panes can be reordered and
     * detached, so `panes[0]` is not necessarily the price pane. Indicators without an explicit
     * pane assignment are drawn here, and the price axis getters read their window from it.
     */
    public pricePane!: ChartPane;

    /**
     * The grid of the price pane.
     *
     * Kept for callers that only ever dealt with a single grid; use `panes` for anything that has
     * to handle every pane.
     */
    public get grid(): ChartGrid {
        return this.pricePane.grid;
    }

    /**
     * Releases the DOM elements the chart created. Call after removing the chart from the scene.
     */
    public dispose(): void {
        for (const pane of this.panes)
            pane.dispose();

        this._domBarHover.remove();
        document.removeEventListener('mousemove', this.positionBarHover);

        for (const mesh of this.hoverColumnMeshes.values()) {
            this.remove(mesh);
            mesh.geometry.dispose();
        }

        this.hoverColumnMeshes.clear();
        this.hoverColumnMaterial?.dispose();
        this.hoverColumnMaterial = null;
    }

    /**
     * Number of bars that is currently visible in the chart.
     */
    public numBarsVisible: number = 0;

    /**
     * Initial number of bars in the chart with zoom 1.
     */
    public numInitialBars: number = 0;

    /**
     * The width of each bar in the chart. This will be used to layout the bars in the series.
     */
    public barWidth: number = 0.1;

    /**
     * The spacing between bars in the chart. This will be used to layout the bars in the series.
     */
    public barSpacing: number = 0.05;

    /**
     * Height of a single pane in world units. Every pane has the same height; the chart's total
     * height is `panes.length * fixedChartHeight` plus the gaps between the panes.
     */
    public fixedChartHeight: number = 1.0;

    /**
     * Vertical gap between two adjacent panes, in world units.
     *
     * The gap keeps the grids visually separate, so it is easy to tell where one grid ends and the
     * next one starts. It also leaves room for the indicator names above each grid and the time
     * labels under it.
     */
    public paneGap: number = 0.3;

    /**
     * How far, in world units, an insert zone reaches into a grid from the gap next to it.
     *
     * The zone between two grids is the whole `paneGap` plus this tolerance on both sides, so the
     * gap is easy to hit without stealing a noticeable part of the grids.
     */
    public indicatorInsertBand: number = 0.02;

    /**
     * Height, in world units, of the insert zone above the topmost grid and below the bottom-most
     * one.
     *
     * Dropping an indicator there creates a new grid at the very top or the very bottom of the
     * stack. The zone is taller than a gap, because it is the only way to reach those two
     * positions and it also covers the title strip and the time labels drawn outside the grids.
     */
    public indicatorInsertEdge: number = 0.2;
    /**
     * Number of horizontal grid lines in a pane. There are always exactly this many lines.
     */
    public maxHorizontalLines: number = 20;

    /**
     * Maximum number of vertical grid lines (and their labels) drawn on the chart. The actual
     * number can be lower when `minVerticalLineDistance` does not allow that many lines to fit.
     */
    public maxVerticalLines: number = 25;

    /**
     * Minimum distance between two adjacent vertical grid lines, in world units. This keeps the
     * lines and their labels from overlapping when the chart is narrow or zoomed out.
     */
    public minVerticalLineDistance: number = 0.05;

    /**
     * Lowest price of the price pane's window. Aligned to a multiple of `priceStep`.
     */
    public get priceMin(): number {
        return this.pricePane?.priceMin ?? 0;
    }

    /**
     * Highest price of the price pane's window.
     */
    public get priceMax(): number {
        return this.pricePane?.priceMax ?? 1;
    }

    /**
     * Price difference between two adjacent horizontal lines of the price pane.
     */
    public get priceStep(): number {
        return this.pricePane?.priceStep ?? 0;
    }

    /**
     * Number of decimal digits used to display prices. Taken from the `symbol_digits` of the first
     * price indicator, because a chart only ever displays a single symbol.
     */
    public get priceDigits(): number {
        return this.pricePane?.priceDigits ?? 5;
    }

    /**
     * Whether the chart contains at least one price indicator. When false, the chart has no price
     * axis and non-price indicators are mapped onto a fixed 0..100 range.
     */
    public get hasPriceIndicator(): boolean {
        return this.pricePane?.hasPriceSeries ?? false;
    }

    /**
     * The width of the chart. This is calculated based on the bounding box of the chart.
     *
     * The box grows to cover panes that were dragged out of the stack, so this is the extent of
     * everything the chart draws. Use `baseChartWidth` for the bar grid itself.
     */
    public get chartWidth(): number {
        return this.getBBox().max.x - this.getBBox().min.x;
    }

    /**
     * Width of the bar grid itself, i.e. the width every pane is drawn at.
     *
     * Derived from the *initial* bar count, so it does not change when the chart is zoomed or when
     * a pane is dragged out of the stack. The series are positioned from this, so a detached pane
     * does not shift the bars of the stacked ones.
     */
    public get baseChartWidth(): number {
        return this.numInitialBars * (this.barWidth + this.barSpacing);
    }

    /**
     * The height of the chart, i.e. the combined height of all of its panes and the gaps between
     * them.
     */
    public get chartHeight(): number {
        if (this.panes.length === 0)
            return 0;

        return this.panes.length * this.fixedChartHeight + (this.panes.length - 1) * this.paneGap;
    }

    /**
     * Current world-space distance between two adjacent bars, i.e. the on-screen bar spacing.
     *
     * This follows the zoom level, so it is the right reference for anything that has to stay
     * proportional to the bars on screen (edge fade, hover markers). Use `barStep` for the
     * unzoomed spacing that `scrollX` is expressed in.
     */
    public get verticalLineDistance(): number {
        return this.worldPerBar;
    }

    /**
     * Current vertical distance between horizontal grid lines of a pane.
     *
     * Zooming is horizontal only, so the vertical spacing never changes with the zoom level.
     */
    public get horizontalLineDistance(): number {
        return this.fixedChartHeight / this.maxHorizontalLines;
    }

    /**
     * The initial (zoom x1) vertical distance between grid lines, based on the bar width and spacing.
     */
    public get initialVerticalLineDistance(): number {
        return this.barWidth + this.barSpacing;
    }

    /**
     * The initial (zoom x1) horizontal distance between grid lines, based on the bar width and spacing.
     */
    public get initialHorizontalLineDistance(): number {
        return this.fixedChartHeight / this.maxHorizontalLines;
    }

    /**
     * Returns true if the given indicator value range represents prices (or price differences),
     * i.e. values that belong on the chart's price axis.
     */
    public static isPriceValueRange(valueRange: ENUM_IDATA_VALUE_RANGE | undefined | null): boolean {
        return valueRange === ENUM_IDATA_VALUE_RANGE.IDATA_RANGE_PRICE ||
            valueRange === ENUM_IDATA_VALUE_RANGE.IDATA_RANGE_PRICE_DIFF ||
            valueRange === ENUM_IDATA_VALUE_RANGE.IDATA_RANGE_PRICE_ON_SIGNAL;
    }

    /**
     * Converts a price into a world-space Y coordinate inside the price pane.
     */
    public priceToWorldY(price: number): number {
        return this.pricePane?.valueToWorldY(price) ?? 0;
    }

    /**
     * Converts a world-space Y coordinate inside the price pane back into a price.
     */
    public worldYToPrice(worldY: number): number {
        return this.pricePane?.worldYToValue(worldY) ?? 0;
    }

    /**
     * Lowest value of the default non-price indicator window. Indicators whose values fit this
     * window (e.g. RSI, Stochastic) are drawn on the conventional 0..100 scale.
     */
    public static readonly DEFAULT_VALUE_MIN: number = 0;

    /**
     * Highest value of the default non-price indicator window.
     */
    public static readonly DEFAULT_VALUE_MAX: number = 100;

    /**
     * Converts a non-price indicator value into a world-space Y coordinate inside the first
     * (price) pane.
     *
     * The value is mapped from the given window onto the pane's full height, so `valueMin` sits
     * at the bottom of the pane and `valueMax` at the top. The window defaults to 0..100, but
     * indicators that use another scale (e.g. WPR, which is -100..0) pass their own window —
     * otherwise their values would be mapped outside of the pane and never be drawn.
     */
    public valueToWorldY(
        value: number,
        valueMin: number = Chart.DEFAULT_VALUE_MIN,
        valueMax: number = Chart.DEFAULT_VALUE_MAX
    ): number {
        const range = valueMax - valueMin;

        if (!Number.isFinite(range) || range <= 0)
            return 0;

        return (value - valueMin) / range * this.fixedChartHeight;
    }

    /**
     * Returns the series belonging to the indicator with the given front-end UUID, or null.
     *
     * Indicators of the same type share their `indicator_info.name`, so the UUID the runner
     * assigns to each instance is the only way to tell them apart.
     */
    public findSeriesByUid(uid: string): Series | null {
        for (const series of this.series) {
            if (series.data?.indicator_info?.uid === uid)
                return series;
        }

        return null;
    }

    /** User-given indicator names by indicator UUID, shown in the chart's popups. */
    private indicatorNames: Record<string, string> = {};

    /**
     * Sets the names the popups show for the indicators, keyed by indicator UUID.
     */
    public setIndicatorNames(names: Record<string, string>): void {
        this.indicatorNames = names;

        for (const pane of this.panes) {
            pane.grid.updateLabels();
            pane.refreshTitle();
        }
    }

    /**
     * Returns the name to show for a series: the user-given name, or the indicator type id when
     * none is set.
     */
    public getIndicatorDisplayName(info: { name?: string; uid?: string } | undefined): string {
        const typeId = Chart.stripIndicatorIndex(info?.name ?? '');

        return this.indicatorNames[info?.uid ?? '']?.trim() || typeId;
    }

    /**
     * Removes the `(index) ` prefix the wasm layer puts in front of indicator names.
     */
    public static stripIndicatorIndex(name: string): string {
        return name.replace(/^\(\d+\)\s*/, '');
    }

    /**
     * Returns the titles of the values of the given indicator, in the order the values are emitted.
     *
     * The titles are configured in `AppStaticSettings` and follow the buffer names MetaTrader uses
     * for the same indicator (e.g. Alligator's Jaw, Teeth and Lips). An empty array is returned for
     * indicators that have no configured titles, so callers can fall back to unlabelled values.
     *
     * @param indicatorName The `indicator_info.name` of the series, e.g. `(42) Alligator`.
     */
    public static getValueTitles(indicatorName: string | undefined): string[] {
        if (!indicatorName)
            return [];

        const typeId = Chart.stripIndicatorIndex(indicatorName);
        const indicator = AppStaticSettings.indicators.find(candidate => candidate.typeId === typeId);

        return indicator?.valueTitles ?? [];
    }

    /**
     * Shows or hides the series belonging to the given indicator type.
     *
     * Hidden series are skipped by rendering and by the last-price lines, so they disappear from
     * the chart entirely without losing their data.
     */
    public setSeriesVisible(uid: string, visible: boolean): void {
        let changed = false;

        for (const series of this.series) {
            if (series.data?.indicator_info?.uid !== uid)
                continue;

            if (series.visible === visible)
                continue;

            series.visible = visible;
            changed = true;
        }

        // Redraw immediately so the change is visible without waiting for the next scroll/zoom.
        if (changed)
            this.refreshSeriesData();
    }

    /**
     * Isolates a single indicator: it stays at full opacity while every other indicator is faded.
     *
     * This is driven by the chart's "Isolate" selector rather than by the pointer. Passing `null`
     * turns isolation off.
     *
     * @param isolatedUid UUID of the indicator to keep at full opacity, or `null` to show everything.
     * @param dimFactor Opacity applied to the other indicators, 0..1.
     */
    public setSeriesIsolated(isolatedUid: string | null, dimFactor: number = Chart.DIMMED_OPACITY): void {
        this.isolatedUid = isolatedUid;
        this.applySeriesDimming(dimFactor);
    }

    /**
     * Indicator the user isolated through the chart's "Isolate" selector, or `null`.
     */
    public isolatedUid: string | null = null;

    /**
     * Pushes the current dim factors to every series and redraws the parts of the grid that mirror
     * them.
     *
     * The isolated indicator is kept at full opacity; everything else is faded. When no indicator
     * is isolated every series is drawn normally.
     */
    private applySeriesDimming(dimFactor: number): void {
        const highlighted = new Set<string>();

        if (this.isolatedUid !== null)
            highlighted.add(this.isolatedUid);

        for (const series of this.series) {
            const uid = series.data?.indicator_info?.uid;
            const dimmed = highlighted.size > 0 && (!uid || !highlighted.has(uid));

            series.setDimFactor(dimmed ? dimFactor : 1);
        }

        // The last-price lines and their labels are drawn by the grids, which read the series' dim
        // factors, so they have to be redrawn as well.
        for (const pane of this.panes) {
            pane.grid.updateColors();
            pane.grid.updateLabels();
        }
    }

    /** Opacity applied to the indicators that are not being configured. */
    public static readonly DIMMED_OPACITY: number = 0.03;

    /**
     * Assigns one explicit color per value channel to the series belonging to the given indicator
     * type, so every line of a multi-value indicator can be colored on its own.
     *
     * Passing an empty array clears the overrides, so the series falls back to its palette colors.
     */
    public setSeriesColors(uid: string, colors: (number | null)[]): void {
        let changed = false;

        for (const series of this.series) {
            if (series.data?.indicator_info?.uid !== uid)
                continue;

            series.setColorOverrides(colors);
            changed = true;
        }

        if (changed)
            this.refreshSeriesData();
    }

    /**
     * Returns one entry per price indicator of every pane that has a single value or four values
     * (OHLC).
     *
     * The value used is the indicator's last value — the close price for OHLC indicators. Price
     * indicators with any other number of values are skipped, as their last value cannot be
     * interpreted as a price.
     */
    public get lastPriceLines(): ChartLastPriceLine[] {
        const result: ChartLastPriceLine[] = [];

        for (const pane of this.panes)
            result.push(...pane.lastPriceLines);

        return result;
    }

    /**
     * The start index of the data window currently displayed in the chart. Updated after scroll.
     */
    public startIndex: number = 0;

    /**
     * Horizontal scroll position of the chart
     */
    public scrollX: number = 0;

    /**
     * The target horizontal scroll position of the chart. This can be used for smooth scrolling animations.
     */
    public targetScrollX: number = 0;

    /**
     * The pane the pointer is currently over, or `null` when it is over none of them.
     *
     * Vertical scrolling is applied to this pane only, so dragging inside one grid never moves the
     * others. Horizontal scrolling stays chart-wide, because every grid shares the same bars.
     */
    public hoveredPane: ChartPane | null = null;

    /**
     * Returns the pane that contains the given chart-local position, or `null` when the position
     * falls into a gap between two panes or outside of the chart.
     *
     * `gridY` is used rather than `offsetY`, so a detached pane is found where it is actually
     * drawn instead of where it would sit in the stack.
     *
     * A detached pane is drawn on top of the stack, so it wins wherever it covers the position —
     * that keeps it scrollable even when it overlaps a grid that is still in the stack, which
     * happens as soon as it is detached because the remaining panes close the gap it left behind.
     *
     * It only covers its own horizontal extent, though, because it can be moved sideways: pointing
     * at a stacked grid that happens to share the detached pane's vertical band must select that
     * grid, not the detached pane floating next to it.
     *
     * @param localY Chart-local Y of the position.
     * @param localX Chart-local X of the position. When given, a detached pane is only matched
     * inside its own horizontal extent.
     */
    public getPaneAtY(localY: number, localX?: number): ChartPane | null {
        // Detached panes are drawn on top, so they are checked first.
        for (const pane of this.panes) {
            if (!pane.detached)
                continue;

            if (localY < pane.gridY || localY > pane.gridY + pane.height)
                continue;

            if (localX !== undefined) {
                const box = pane.getBBox();

                if (localX < box.min.x || localX > box.max.x)
                    continue;
            }

            return pane;
        }

        for (const pane of this.panes) {
            if (pane.detached)
                continue;

            if (localY < pane.gridY || localY > pane.gridY + pane.height)
                continue;

            // A stacked pane is centered on the chart, but the canvas around it is empty. When the
            // X position is given, the pane is only matched inside its own horizontal extent, so
            // pointing beside a grid does not count as pointing at it.
            if (localX !== undefined) {
                const box = pane.getBBox();

                if (localX < box.min.x || localX > box.max.x)
                    continue;
            }

            return pane;
        }

        return null;
    }

    /**
     * Highlights one of the panes as the drop target of a dragged indicator, or clears the
     * highlight when `uuid` is `null`.
     *
     * The highlight is a real 3D quad drawn over the pane, so it follows the camera together with
     * the grid instead of being a flat rectangle on top of the canvas.
     */
    public setHighlightedPane(uuid: string | null): void {
        for (const pane of this.panes)
            pane.setHighlighted(pane.uuid === uuid);
    }

    /**
     * Green horizontal line marking where a detached pane would be re-attached, or `null` when no
     * drop position is being previewed.
     */
    private dropLine: Gfx.Line | null = null;

    /** Material of `dropLine`. */
    private dropLineMaterial: Gfx.LineBasicMaterial | null = null;

    /** Lazily creates the line that previews where a detached pane would be attached. */
    private ensureDropLine(): Gfx.Line {
        if (this.dropLine)
            return this.dropLine;

        this.dropLineMaterial = new Gfx.LineBasicMaterial({
            color: 0x4caf50,
            transparent: true,
            opacity: 1,
            depthTest: false,
            depthWrite: false,
        });

        this.dropLine = new Gfx.Line(
            new Gfx.BufferGeometry().setFromPoints([
                new Gfx.Vector3(0, 0, 0),
                new Gfx.Vector3(1, 0, 0),
            ]),
            this.dropLineMaterial
        );
        this.dropLine.renderOrder = 999;
        this.dropLine.frustumCulled = false;
        this.dropLine.visible = false;

        this.add(this.dropLine);

        return this.dropLine;
    }

    /**
     * Shows the green line that previews where a detached pane would be attached, or hides it when
     * `y` is `null`.
     *
     * @param y Chart-local Y of the line, i.e. the top edge of the pane it would be inserted above.
     */
    public setDropLine(y: number | null): void {
        if (y === null) {
            if (this.dropLine)
                this.dropLine.visible = false;

            return;
        }

        const line = this.ensureDropLine();
        const halfWidth = this.numInitialBars * (this.barWidth + this.barSpacing) / 2;

        // The geometry runs from x = 0 to x = 1, so it is scaled to the grid's width and shifted
        // left by half of it — otherwise the line would start in the middle of the grid.
        line.position.set(-halfWidth, y, 0);
        line.scale.set(halfWidth * 2, 1, 1);
        line.visible = true;
    }

    /**
     * Outline that follows the cursor while a stacked pane is dragged.
     *
     * The pane itself stays in the stack until it is dropped, so this ghost is what shows where it
     * would end up.
     */
    private dragGhost: Gfx.LineLoop | null = null;

    /** Material of `dragGhost`. */
    private dragGhostMaterial: Gfx.LineBasicMaterial | null = null;

    /**
     * Shows the ghost outline at the given chart-local position, or hides it when `x` is `null`.
     *
     * The position uses the same convention as a pane's grid origin: `x` is the horizontal center
     * and `y` is the bottom edge. That way the ghost lines up exactly with where the pane will be
     * placed when it is dropped.
     *
     * @param x Chart-local X of the ghost's center, or `null` to hide it.
     * @param y Chart-local Y of the ghost's bottom edge.
     */
    public setDragGhost(x: number | null, y: number = 0): void {
        if (x === null) {
            if (this.dragGhost)
                this.dragGhost.visible = false;

            return;
        }

        if (!this.dragGhost) {
            this.dragGhostMaterial = new Gfx.LineBasicMaterial({
                color: 0x4caf50,
                transparent: true,
                opacity: 0.9,
                depthTest: false,
                depthWrite: false,
            });

            this.dragGhost = new Gfx.LineLoop(
                new Gfx.BufferGeometry().setFromPoints([
                    new Gfx.Vector3(-0.5, -0.5, 0),
                    new Gfx.Vector3(0.5, -0.5, 0),
                    new Gfx.Vector3(0.5, 0.5, 0),
                    new Gfx.Vector3(-0.5, 0.5, 0),
                ]),
                this.dragGhostMaterial
            );
            this.dragGhost.renderOrder = 999;
            this.dragGhost.frustumCulled = false;

            this.add(this.dragGhost);
        }

        const width = this.numInitialBars * (this.barWidth + this.barSpacing);

        // `x` is the center and `y` the bottom edge, matching a pane's grid origin.
        this.dragGhost.position.set(x, y + this.fixedChartHeight / 2, 0);
        this.dragGhost.scale.set(width, this.fixedChartHeight, 1);
        this.dragGhost.visible = true;
    }

    /**
     * Returns the index a detached pane would be inserted at when dropped at the given chart-local
     * position, or `null` when the position is too far from the stack to attach.
     *
     * The stack is the list of panes that are still attached, topmost first. Dropping above the
     * first one inserts at 0, dropping below the last one appends.
     *
     * Both axes are checked: a pane dragged sideways out of the stack must stay detached, even
     * when its vertical position still lines up with a gap between two grids.
     *
     * @param localX Chart-local X of the cursor.
     * @param localY Chart-local Y of the cursor.
     * @param tolerance Maximum distance from the stack, in world units, that still attaches.
     */
    public getAttachIndexAt(localX: number, localY: number, tolerance: number = 0.25): number | null {
        const stacked = this.panes.filter(pane => !pane.detached);

        if (stacked.length === 0)
            return 0;

        const halfWidth = this.numInitialBars * (this.barWidth + this.barSpacing) / 2;

        // Dragged sideways out of the stack, so the pane stays detached.
        if (localX < -halfWidth - tolerance || localX > halfWidth + tolerance)
            return null;

        const top = stacked[0].offsetY + stacked[0].height;
        const bottom = stacked[stacked.length - 1].offsetY;

        if (localY > top + tolerance || localY < bottom - tolerance)
            return null;

        // The insertion index is the first pane whose middle is below the cursor.
        for (let i = 0; i < stacked.length; i++) {
            const middle = stacked[i].offsetY + stacked[i].height / 2;

            if (localY > middle)
                return i;
        }

        return stacked.length;
    }

    /**
     * Returns the chart-local Y of the line that previews attaching a pane at `index`.
     */
    public getAttachLineY(index: number): number {
        const stacked = this.panes.filter(pane => !pane.detached);

        if (stacked.length === 0)
            return 0;

        if (index <= 0)
            return stacked[0].offsetY + stacked[0].height + this.paneGap / 2;

        if (index >= stacked.length)
            return stacked[stacked.length - 1].offsetY - this.paneGap / 2;

        return stacked[index].offsetY + stacked[index].height + this.paneGap / 2;
    }

    /**
     * Resolves where an indicator dragged over the chart would be dropped.
     *
     * Returns `null` when the position is outside the chart, `{ kind: 'insert', index }` when it
     * falls into the zone around a pane boundary (above the first grid, between two grids, or
     * below the last one), and `{ kind: 'pane', pane }` when it is inside a grid.
     *
     * @param localX Chart-local X of the cursor.
     * @param localY Chart-local Y of the cursor.
     */
    public getIndicatorDropTargetAt(localX: number, localY: number): ChartIndicatorDropTarget | null {
        const stacked = this.panes.filter(pane => !pane.detached);

        // A detached pane sits wherever the user put it, so it is resolved from its own box before
        // the stack is considered — otherwise a pane dragged above the stack would be shadowed by
        // the "insert above the topmost grid" zone.
        for (const pane of this.panes) {
            if (!pane.detached)
                continue;

            const box = pane.getBBox();

            if (localX >= box.min.x && localX <= box.max.x && localY >= box.min.y && localY <= box.max.y)
                return { kind: 'pane', pane };
        }

        if (stacked.length === 0)
            return null;

        const halfWidth = this.numInitialBars * (this.barWidth + this.barSpacing) / 2;

        if (localX < -halfWidth || localX > halfWidth)
            return null;

        // The insert zones are checked before the grids, so the gap between two grids always
        // creates a new grid instead of being swallowed by the grid above or below it.
        const insertIndex = this.getIndicatorInsertIndexAt(localY);

        if (insertIndex !== null)
            return { kind: 'insert', index: insertIndex };

        for (const pane of stacked) {
            if (localY < pane.offsetY || localY > pane.offsetY + pane.height)
                continue;

            return { kind: 'pane', pane };
        }

        return null;
    }

    /**
     * Returns the stack index at which a new grid would be inserted when an indicator is dropped
     * at the given chart-local Y, or `null` when the position is inside a grid.
     *
     * The zone between two grids is the whole `paneGap` plus `indicatorInsertBand` on both sides,
     * so the gap is easy to hit without stealing a noticeable part of the grids. Above the topmost
     * grid and below the bottom-most one the zone is `indicatorInsertEdge` tall, which is where the
     * title strip and the time labels are drawn.
     *
     * @param localY Chart-local Y of the cursor.
     */
    public getIndicatorInsertIndexAt(localY: number): number | null {
        const stacked = this.panes.filter(pane => !pane.detached);

        if (stacked.length === 0)
            return 0;

        const band = this.indicatorInsertBand;
        const edge = this.indicatorInsertEdge;
        const top = stacked[0].offsetY + stacked[0].height;

        // Above the topmost grid, i.e. on its title strip or higher.
        if (localY >= top - edge)
            return 0;

        const bottom = stacked[stacked.length - 1].offsetY;

        // Below the bottom-most grid, i.e. on its time labels or lower.
        if (localY <= bottom + edge)
            return stacked.length;

        // Between two grids: the gap spans `offsetY - paneGap .. offsetY` of the upper grid.
        for (let i = 0; i < stacked.length - 1; i++) {
            const gapTop = stacked[i].offsetY;
            const gapBottom = gapTop - this.paneGap;

            if (localY <= gapTop + band && localY >= gapBottom - band)
                return i + 1;
        }

        return null;
    }

    /**
     * Re-attaches a pane at the given index of the stack.
     *
     * Works for a detached pane and for a stacked one that is being reordered.
     *
     * @param pane The pane to attach.
     * @param index Position in the stack, 0 = topmost.
     */
    public attachPaneAt(pane: ChartPane, index: number): void {
        const wasDetached = pane.detached;

        pane.attach();

        // Move the pane to its new position in the list, so the stack order matches the drop.
        const current = this.panes.indexOf(pane);

        if (current >= 0)
            this.panes.splice(current, 1);

        const stacked = this.panes.filter(candidate => !candidate.detached);

        // The index was computed while a stacked pane was still in the list; removing it shifts
        // every later slot down by one.
        if (!wasDetached && current >= 0 && current < index)
            index--;

        const target = stacked[index] ?? null;
        const insertAt = target ? this.panes.indexOf(target) : this.panes.length;

        this.panes.splice(insertAt, 0, pane);

        this.layoutPanes();
        this.assignSeriesToPanes();
        this.refreshSeriesData();

        // The stack order changed, so the app has to persist it.
        this.onPanesReordered?.();
    }

    /**
     * Outlines the pane the given indicator is drawn in, or clears every outline when `uid` is
     * `null`.
     *
     * Used while the user hovers an indicator in the configuration panel, so it is obvious which
     * grid the indicator belongs to. The outline is a real 3D object, so it follows the camera
     * together with the grid.
     */
    public setOutlinedIndicator(uid: string | null): void {
        const pane = uid ? this.getPaneForIndicator(uid) : null;

        for (const candidate of this.panes)
            candidate.setOutlined(candidate === pane);
    }

    /**
     * Indicates whether the bounding box of the chart needs to be recalculated.
     */
    public invalidatedBBox: boolean = true;

    /**
     * The cached bounding box of the chart. This will be recalculated if invalidatedBBox is true.
     */
    public bbox: Gfx.Box3 | null = null;

    /**
     * Cached OHLC values, invalidated whenever new data is set via setData().
     */
    private cachedOHLC: { o: number, h: number, l: number, c: number } | null = null;

    /**
     * Smallest zoom level the chart can be zoomed out to. Zooming out shows more bars, so this
     * also caps how many bars can be visible at once.
     */
    public static readonly MIN_ZOOM: number = 1 / 8;

    /**
     * Largest zoom level the chart can be zoomed in to.
     */
    public static readonly MAX_ZOOM: number = 8;

    /**
     * Multiplier applied to the chart's zoom for one mouse-wheel notch. Fractional notches (e.g.
     * trackpads) scale the multiplier exponentially, so the zoom stays smooth.
     */
    public static readonly ZOOM_WHEEL_FACTOR: number = 1.2;

    /**
     * The zoom level of the chart. This will be used to scale the chart and its contents.
     */
    private _zoom: number = 1.0;

    /**
     * Gets the current zoom level of the chart.
     */
    public get zoom(): number {
        return this._zoom;
    }

    /**
     * Sets the current zoom level of the chart.
     *
     * The value is clamped to `MIN_ZOOM`..`MAX_ZOOM`, so callers do not have to guard against
     * zooming the chart out of existence.
     */
    public set zoom(value: number) {
        this._zoom = Chart.clampZoom(value);
        this.numBarsVisible = Math.max(1, Math.floor(this.numInitialBars / this._zoom));

        this.refreshSeriesData();
    }

    /**
     * Clamps the given zoom level to the range the chart supports.
     */
    public static clampZoom(zoom: number): number {
        if (!Number.isFinite(zoom))
            return 1;

        return Math.max(Chart.MIN_ZOOM, Math.min(zoom, Chart.MAX_ZOOM));
    }

    /**
     * World-space distance between two adjacent bars at the current zoom level.
     *
     * `scrollX` is measured in these units, so this is what converts a scroll offset into a
     * number of bars and back.
     */
    public get worldPerBar(): number {
        return this.barStep * this.zoom;
    }

    /**
     * Unzoomed world-space distance between two adjacent bars.
     *
     * This is the spacing `Series.layoutBars()` places the bars at, before the zoom factor is
     * applied, and it is what `scrollX` is expressed in.
     */
    public get barStep(): number {
        return this.barWidth + this.barSpacing;
    }

    /**
     * Zooms the chart by the given factor while keeping the bar under a horizontal position fixed
     * on screen.
     *
     * The anchor is what makes wheel zooming feel natural: the bar under the cursor stays under
     * the cursor instead of the chart growing around its centre.
     *
     * @param factor Multiplier applied to the current zoom. Values above 1 zoom in, below 1 zoom out.
     * @param anchorFraction Horizontal position inside the chart, 0 = left edge, 1 = right edge.
     */
    public zoomBy(factor: number, anchorFraction: number = 0.5): void {
        const previousZoom = this.zoom;
        const nextZoom = Chart.clampZoom(previousZoom * factor);

        if (nextZoom === previousZoom)
            return;

        const anchor = Number.isFinite(anchorFraction)
            ? Math.max(0, Math.min(anchorFraction, 1))
            : 0.5;

        // Fractional bar index currently under the anchor, in dataset coordinates. `scrollX` is
        // measured in on-screen bar widths, so it has to be divided by the *current* spacing.
        const anchorBar = this.scrollX / this.worldPerBar + anchor * this.numBarsVisible;

        this.zoom = nextZoom;

        // The visible window changed size, so the scroll offset has to be recomputed to put the
        // same bar back under the anchor. Snapping avoids a visible slide while the smooth
        // scroll interpolation catches up. Zooming is horizontal only, so the vertical scroll of
        // the panes is left untouched.
        this.scrollTo((anchorBar - anchor * this.numBarsVisible) * this.worldPerBar, undefined, true);
    }

    private _domBarHover: HTMLElement = document.createElement('div');

    private positionBarHover = (event: MouseEvent): void => {
        this._domBarHover.style.left = `${event.pageX + 10}px`;
        this._domBarHover.style.top = `${event.pageY + 10}px`;
    };

    /**
     * Index of the bar slot (within the visible window) the mouse is currently hovering, or -1.
     *
     * A slot is shared by every series of the chart, so hovering a single bar reports the values of
     * *all* indicators at that bar rather than only the one under the cursor.
     */
    public hoveredBarIndex: number = -1;

    /**
     * Sets the hovered bar slot and highlights that bar in every series of the chart.
     *
     * Pass -1 to clear the hover state. The previous slot is cleared in the same pass, so moving
     * the cursor from one bar to the next never leaves a stale highlight behind.
     */
    public setHoveredBarIndex(index: number): void {
        const clamped = index >= 0 && index < this.numBarsVisible ? index : -1;

        if (this.hoveredBarIndex === clamped)
            return;

        const previous = this.hoveredBarIndex;
        this.hoveredBarIndex = clamped;

        this.applyHoverHighlight(previous, clamped);
    }

    /**
     * Applies the hover flag to the given bar slots of every series and refreshes their colors.
     *
     * Both the previously hovered and the newly hovered slot are handled in one pass, so a series
     * never keeps two highlighted bars.
     */
    private applyHoverHighlight(previous: number, current: number): void {
        for (const series of this.series) {
            for (const barIndex of [previous, current]) {
                if (barIndex < 0 || barIndex >= series.bars.length)
                    continue;

                const bar = series.bars[barIndex];

                if (!bar)
                    continue;

                bar.hovered = barIndex === current;
                series.updateBarColor(barIndex);
            }
        }

        this.updateHoverColumn();
    }

    /**
     * Drops every hover highlight, including the flags left on `Bar` objects that are reused
     * across datasets. Called when the data is replaced, where the old slot indices are meaningless.
     */
    private clearHoverHighlight(): void {
        this.hoveredBarIndex = -1;

        for (const series of this.series) {
            for (const bar of series.bars)
                bar.hovered = false;
        }

        this.updateHoverColumn();
    }

    /**
     * Vertical guides marking the hovered bar column, one per pane.
     *
     * Candlestick series highlight the hovered bar through its own color, but line series have no
     * per-bar geometry, so a guide is what makes the hovered column visible for every indicator.
     *
     * A guide is drawn per pane rather than once for the whole chart: a detached pane sits at its
     * own X (`detachedX`) and Y (`gridY`), so a single chart-wide line would only ever cover the
     * stacked panes or the detached one, never both.
     */
    private hoverColumnMeshes: Map<ChartPane, Gfx.Line> = new Map();

    /** Material shared by every hovered-column guide. */
    private hoverColumnMaterial: Gfx.LineBasicMaterial | null = null;

    /** Lazily creates the vertical guide used to mark the hovered bar column in the given pane. */
    private ensureHoverColumn(pane: ChartPane): Gfx.Line {
        const existing = this.hoverColumnMeshes.get(pane);

        if (existing)
            return existing;

        if (!this.hoverColumnMaterial) {
            this.hoverColumnMaterial = new Gfx.LineBasicMaterial({
                color: 0xffffff,
                transparent: true,
                opacity: 0.35,
                depthTest: false,
                depthWrite: false,
            });
        }

        const geometry = new Gfx.BufferGeometry().setFromPoints([
            new Gfx.Vector3(0, 0, 0),
            new Gfx.Vector3(0, 1, 0),
        ]);

        const mesh = new Gfx.Line(geometry, this.hoverColumnMaterial);
        mesh.visible = false;
        mesh.renderOrder = 997;

        this.add(mesh);
        this.hoverColumnMeshes.set(pane, mesh);

        return mesh;
    }

    /**
     * Positions and shows/hides the hovered-column guides.
     *
     * Every pane gets its own guide, placed at the hovered bar's X position within that pane and
     * spanning only that pane's height. The X is the same for every series of a pane because they
     * all share the chart's bar layout, but a detached pane is offset horizontally, so the guide
     * follows the pane's own series offset.
     */
    private updateHoverColumn(): void {
        // Hide every guide first; the ones that still apply are shown again below.
        for (const mesh of this.hoverColumnMeshes.values())
            mesh.visible = false;

        if (this.hoveredBarIndex < 0)
            return;

        for (const pane of this.panes) {
            // Any series of the pane that covers the hovered bar can supply its X position. Series
            // that start later (e.g. an MA) simply have no values there, so the first one that
            // does is used.
            let posX: number | null = null;
            let offsetX = 0;

            for (const series of pane.series) {
                const bar = series.bars[this.hoveredBarIndex];

                if (!bar || bar.values.length === 0)
                    continue;

                posX = bar.posX;
                offsetX = series.position.x;
                break;
            }

            // An empty grid has no series to take the position from, so it is derived from the
            // chart's own bar layout instead. This keeps the guide visible on grids that have no
            // indicators attached yet.
            if (posX === null) {
                const paneOffsetX = pane.detached ? pane.detachedX : 0;
                const shiftedPositionX = this.scrollX % this.worldPerBar;

                posX = (this.hoveredBarIndex + 1) * (this.barWidth + this.barSpacing) * this.zoom;
                offsetX = -this.baseChartWidth / 2 - shiftedPositionX + paneOffsetX;
            }

            const mesh = this.ensureHoverColumn(pane);

            // `bar.posX` is series-local, so the series' own offset (which carries the horizontal
            // scroll and the pane's detached X) has to be added to place the guide in chart space.
            // The guide spans only this pane, so it starts at the pane's bottom edge.
            mesh.position.set(offsetX + posX, pane.gridY, 0);
            mesh.scale.set(1, pane.height, 1);
            mesh.visible = true;
        }
    }

    /**
     * Formats the values of a single bar for the hover tooltip.
     *
     * Price series use the chart's price precision and non-price indicators are shown with two
     * decimals. Every value is prefixed with its bolded title (e.g. "**Jaw** 1.2345"), taken from
     * the indicator's `valueTitles` in `AppStaticSettings`, so the values can be told apart, and
     * is drawn in the color of its own line so the tooltip matches the chart.
     */
    private formatBarValues(series: Series, values: number[]): string {
        const digits = series.isPriceSeries ? this.priceDigits : 2;
        const format = (value: number): string => Number.isFinite(value) ? value.toFixed(digits) : '—';
        const titles = Chart.getValueTitles(series.data?.indicator_info?.name);

        // Fallback for a four-value price series without configured titles (e.g. Heiken Ashi).
        const fallbackTitles = values.length === 4 && series.isPriceSeries
            ? ['O', 'H', 'L', 'C']
            : [];

        return values.map((value, index) => {
            const title = titles[index] ?? fallbackTitles[index];
            const color = Series.formatColor(series.getValueChannelColorNumber(index));
            const text = title
                ? `<b>${Chart.escapeHtml(title)}</b> ${format(value)}`
                : format(value);

            return `<span style="color:${color}">${text}</span>`;
        }).join(' ');
    }

    /**
     * Escapes text so indicator names can be embedded in the tooltip's markup safely.
     */
    private static escapeHtml(text: string): string {
        return text
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
    }

    /**
     * Formats a bar timestamp (ms) as "D Mon YYYY HH:MM" for the hover tooltip.
     *
     * The timestamp is shifted back by one hour, matching the grid labels, because the stored
     * times are one hour ahead of the time the bars are meant to represent.
     */
    private static formatBarTime(timeMs: number): string {
        const date = new Date(timeMs - 60 * 60 * 1000);
        const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        const hours = date.getHours().toString().padStart(2, '0');
        const minutes = date.getMinutes().toString().padStart(2, '0');

        return `${date.getDate()} ${months[date.getMonth()]} ${date.getFullYear()} ${hours}:${minutes}`;
    }

    /** Last markup written to the hover tooltip, so the DOM is only touched when it changes. */
    private lastBarHoverHtml: string = '';

    /**
     * Horizontal rule separating the tooltip's timestamp header from the indicator values.
     *
     * Styled by `.chart-tooltip-separator` in `VCanvas3D.vue`, next to the tooltip's own styles.
     */
    private static readonly TOOLTIP_SEPARATOR: string = '<div class="chart-tooltip-separator"></div>';

    /**
     * Updates the labels on the chart, e.g. hover tooltips.
     *
     * The tooltip lists the values of every visible indicator at the hovered bar, one indicator per
     * line, so a single hover reports the whole chart's state instead of just the series under the
     * cursor.
     */
    public updateLabels(): void {
        if (!this._domBarHover.parentElement) {
            this._domBarHover.classList.add('chart-tooltip');
            document.body.appendChild(this._domBarHover);
            document.addEventListener('mousemove', this.positionBarHover);
        }

        const lines: string[] = [];
        let timeMs = 0;

        if (this.hoveredBarIndex >= 0) {
            for (const series of this.series) {
                // Hidden indicators are not drawn, so they must not be reported either.
                if (!series.visible)
                    continue;

                const bar = series.bars[this.hoveredBarIndex];

                if (!bar || bar.values.length === 0)
                    continue;

                if (timeMs === 0 && bar.time_ms > 0)
                    timeMs = bar.time_ms;

                const name = this.getIndicatorDisplayName(series.data?.indicator_info) || 'Series';
                const color = Series.formatColor(series.color);

                lines.push(
                    `<span style="color:${color}">${Chart.escapeHtml(name)}</span>: ${this.formatBarValues(series, bar.values)}`
                );
            }
        }

        const isHovering = lines.length > 0;

        this._domBarHover.style.display = isHovering ? 'block' : 'none';

        if (!isHovering) {
            this.lastBarHoverHtml = '';
            return;
        }

        // The timestamp header is separated from the values by a horizontal rule, so the header
        // does not read as just another indicator line.
        const header = timeMs > 0
            ? `${Chart.formatBarTime(timeMs)}${Chart.TOOLTIP_SEPARATOR}`
            : '';

        const html = header + lines.join('<br>');

        if (html !== this.lastBarHoverHtml) {
            this._domBarHover.innerHTML = html;
            this.lastBarHoverHtml = html;
        }
    }

    /**
     * Called after new data is loaded so external code (e.g. plugins) can react.
     */
    public onDataSet?: () => void;

    /**
     * Returns the start time of the series, or null if there is no data.
     */
    public get startTime(): Date | null {
        if (this.series.length === 0 || this.series[0].bars.length === 0)
            return null;
        
        return new Date(this.series[0].bars[0].time_ms);
    }

    /**
     * Returns the end time of the series, or null if there is no data.
     */
    public get endTime(): Date | null {
        if (this.series.length === 0 || this.series[0].bars.length === 0)
            return null;
        
        return new Date(this.series[0].bars[this.series[0].bars.length - 1].time_ms);
    }

    /**
     * Constructor.
     */
    public constructor(numBars: number, barWidth: number = 0.1, barSpacing: number = 0.05) {
        super();

        this.numInitialBars = numBars;
        this.numBarsVisible = numBars;
        this.barWidth = barWidth;
        this.barSpacing = barSpacing;

        // Every chart starts with a single pane, which holds the price indicators. It stays the
        // price pane for the chart's whole life, even when the panes are reordered or detached.
        this.pricePane = this.addPane(crypto.randomUUID());
    }

    /**
     * Called after a pane was added through the chart's own "Add grid" button.
     *
     * The chart only knows about its Three.js panes, so the app uses this to persist the new grid
     * in the roaming state.
     */
    public onPaneAdded?: (uuid: string) => void;

    /**
     * Called after a pane was removed through the chart's own close button.
     *
     * The chart only knows about its Three.js panes, so the app uses this to drop the grid from
     * the roaming state.
     */
    public onPaneRemoved?: (uuid: string) => void;

    /**
     * Called after the panes were reordered by dragging their title strips.
     *
     * The chart only knows about its Three.js panes, so the app uses this to persist the new
     * stack order in the roaming state.
     */
    public onPanesReordered?: () => void;

    /**
     * Creates a new pane and adds its grid to the chart.
     *
     * @param uuid Persistent identifier of the pane.
     * @returns The created pane.
     */
    public addPane(uuid: string): ChartPane {
        const pane = new ChartPane(this, uuid);

        this.panes.push(pane);
        this.add(pane.grid);

        this.layoutPanes();

        return pane;
    }

    /**
     * Removes a pane and moves its series back to the price pane.
     *
     * Any grid can be removed, but a chart always needs at least one, so the last remaining grid
     * cannot be removed. When the price pane itself is removed, another grid takes over its role.
     *
     * @param uuid Persistent identifier of the pane to remove.
     * @returns True when the pane was removed, false when it does not exist or is the last grid.
     */
    public removePane(uuid: string): boolean {
        const pane = this.panes.find(candidate => candidate.uuid === uuid);

        // A chart always needs at least one grid.
        if (!pane || this.panes.length <= 1)
            return false;

        const index = this.panes.indexOf(pane);
        const wasPricePane = pane === this.pricePane;

        this.panes.splice(index, 1);

        // The pointer cannot be over a pane that no longer exists.
        if (this.hoveredPane === pane)
            this.hoveredPane = null;

        this.remove(pane.grid);
        pane.dispose();

        // The pane's hovered-column guide is owned by the chart, so it has to be dropped here.
        const hoverColumn = this.hoverColumnMeshes.get(pane);

        if (hoverColumn) {
            this.remove(hoverColumn);
            hoverColumn.geometry.dispose();
            this.hoverColumnMeshes.delete(pane);
        }

        // Series of the removed pane fall back to the price pane instead of disappearing.
        for (const series of pane.series) {
            const uid = series.data?.indicator_info?.uid;

            if (uid)
                delete this.paneAssignments[uid];
        }

        // The price pane can be removed too, so another grid takes over its role. The remaining
        // panes still hold their series here, so the one with price indicators is preferred.
        if (wasPricePane)
            this.pricePane = this.pickPricePane();

        this.layoutPanes();
        this.assignSeriesToPanes();
        this.recalculatePaneWindows();
        this.refreshSeriesData();

        return true;
    }

    /**
     * Returns the pane that should take over the price axis.
     *
     * A grid that already holds price indicators is preferred, so the price window keeps its
     * scale; otherwise the first remaining grid is used.
     */
    private pickPricePane(): ChartPane {
        for (const pane of this.panes) {
            if (pane.series.some(series => series.isPriceSeries))
                return pane;
        }

        return this.panes[0];
    }

    /**
     * Indicator UUID to pane UUID assignments.
     *
     * An indicator without an entry is drawn in the price pane, which is what a chart saved
     * before panes existed expects.
     */
    public paneAssignments: Record<string, string> = {};

    /**
     * Sets which pane each indicator is drawn in.
     *
     * @param assignments Indicator UUID to pane UUID map.
     */
    public setPaneAssignments(assignments: Record<string, string>): void {
        this.paneAssignments = { ...assignments };

        this.assignSeriesToPanes();
        this.recalculatePaneWindows();
        this.refreshSeriesData();
    }

    /**
     * Returns the pane the given indicator is drawn in, falling back to the price pane.
     *
     * The fallback is the price pane rather than `panes[0]`, because the panes can be reordered
     * and detached — an indicator without an explicit assignment must stay on the price grid no
     * matter where that grid currently sits in the stack.
     */
    public getPaneForIndicator(uid: string | undefined): ChartPane {
        const paneUuid = uid ? this.paneAssignments[uid] : undefined;
        const pane = paneUuid ? this.panes.find(candidate => candidate.uuid === paneUuid) : undefined;

        return pane ?? this.pricePane;
    }

    /**
     * Distributes the chart's series over the panes according to `paneAssignments`.
     */
    private assignSeriesToPanes(): void {
        for (const pane of this.panes)
            pane.series = [];

        for (const series of this.series) {
            const pane = this.getPaneForIndicator(series.data?.indicator_info?.uid);

            series.pane = pane;
            pane.series.push(series);
        }

        // The panes list their indicators above their top-left corner, so the labels have to
        // follow the new distribution.
        for (const pane of this.panes)
            pane.refreshTitle();
    }

    /**
     * Recomputes the value window of every pane from the data of its series.
     */
    private recalculatePaneWindows(): void {
        for (const pane of this.panes)
            pane.recalculateValueWindow();
    }

    /**
     * Lays the panes out vertically, topmost first.
     *
     * Every pane has the same height, and adjacent panes are separated by `paneGap`, so the chart's
     * total height is `panes.length * height + (panes.length - 1) * gap`. The panes are stacked
     * from the top of the chart downwards, and the bottom-most one is the one that shows the time
     * labels.
     *
     * Detached panes are skipped: they keep the position the user dragged them to, and the
     * remaining panes close the gap they left behind.
     */
    public layoutPanes(): void {
        const height = this.fixedChartHeight;
        const gap = this.paneGap;
        const stacked = this.panes.filter(pane => !pane.detached);
        const totalHeight = stacked.length * height + Math.max(0, stacked.length - 1) * gap;

        for (let i = 0; i < stacked.length; i++) {
            const pane = stacked[i];

            pane.index = i;
            pane.height = height;
            pane.maxHorizontalLines = this.maxHorizontalLines;
            // Pane 0 is the topmost one, so its bottom edge sits at the top of the chart.
            pane.offsetY = totalHeight - (i + 1) * height - i * gap;
            pane.isLast = i === stacked.length - 1;

            pane.grid.position.set(0, pane.offsetY, 0);
            pane.layoutControls();
        }

        // Detached panes keep their own position, but still need their controls laid out.
        for (const pane of this.panes) {
            if (!pane.detached)
                continue;

            pane.height = height;
            pane.maxHorizontalLines = this.maxHorizontalLines;
            pane.isLast = false;

            pane.grid.position.set(pane.detachedX, pane.detachedY, 0);
            pane.layoutControls();
        }

        this.invalidatedBBox = true;
    }

    /**
     * Creates a new series, adds it to the chart, and returns it.
     */
    public addSeries(): Series {
        const series = new Series(this);
        this.series.push(series);
        this.add(series);
        return series;
    }

    /**
     * Sets the data for the chart and immediately feeds all series from the current barsStartIndex.
     *
     * @param data The data to display.
     * @param timeframe Time-frame the chart's bars are built on, as an `ENUM_TIMEFRAMES` value
     * (i.e. `lib.timeframes[id]`). Indicators may run on other time-frames, so this is what
     * decides which series provides the chart's bar grid. When omitted, the longest series is
     * used, which is what a chart whose indicators all share one time-frame wants.
     */
    public setData(data: TesterValuesColumns[] | null, timeframe?: number): void {
        this.data = data;
        this.cachedOHLC = null;
        this.invalidatedBBox = true;

        // The bars are rebuilt below, so any hovered slot from the previous dataset is meaningless.
        // Clearing it also drops the highlight flags on the reused Bar objects.
        this.clearHoverHighlight();
        this.lastBarHoverHtml = '';

        // Bring the wasm value order in line with the renderer's before anything reads the data.
        if (this.data) {
            for (const seriesData of this.data)
                Chart.normalizeSeriesData(seriesData);
        }

        // The timeline maps timestamps onto dataset indices; it must exist before any series is
        // windowed or laid out.
        this.buildTimeline(timeframe);

        if (this.data) {
            for (let i = 0; i < this.data.length; i++) {
                if (this.series.length <= i)
                    this.addSeries();

                this.series[i].setData(this.data[i]);
            }

            // Dropping series that no longer have data, e.g. after an indicator was removed or
            // the roaming state was restored by undo/redo. Without this they would keep drawing
            // their previous values.
            while (this.series.length > this.data.length)
                this.removeSeries(this.series[this.series.length - 1]);
        }
        else {
            // No data at all, so nothing should be drawn.
            while (this.series.length > 0)
                this.removeSeries(this.series[this.series.length - 1]);
        }

        // The panes are laid out before the value windows are computed, because a pane's window
        // depends on its height, and the series are distributed over the panes before either.
        this.layoutPanes();
        this.assignSeriesToPanes();
        this.recalculatePaneWindows();

        for (const series of this.series)
            series.updateGraphics();

        //this.scrollTo(0, 0); // Refresh the chart to reflect the new data.
        this.onDataSet?.();
    }

    /**
     * Returns the numeric values of an indicator data entry.
     *
     * `IndicatorDataEntry.values` is typed as a `CppArray`, but the wasm layer actually hands us a
     * plain JS array (see `IndicatorDataEntryToVal()` in Tester.h), so it is read defensively.
     */
    public static entryValues(entry: IndicatorDataEntry): number[] {
        const values = (entry as unknown as { values?: unknown }).values;

        return Array.isArray(values) ? values as number[] : [];
    }

    /**
     * Index permutation converting the wasm OHLC value order into the renderer's order.
     *
     * The wasm `Indi_OHLC` indicator emits one value per `ENUM_INDI_OHLC_MODE` entry, and that
     * enum is ordered `CLOSE = 0, OPEN = 1, HIGH = 2, LOW = 3` (see `Indi_OHLC.mqh`). The whole
     * renderer, on the other hand, expects the conventional `[open, high, low, close]` order, so
     * the values have to be permuted once, as soon as they enter the front-end.
     */
    private static readonly WASM_OHLC_ORDER: readonly number[] = [1, 2, 3, 0];

    /**
     * Reorders the values of an OHLC indicator entry from the wasm order
     * (`[close, open, high, low]`) into the renderer's order (`[open, high, low, close]`).
     *
     * Only the `OHLC` indicator is reordered: other indicators that happen to return four values
     * (e.g. Heiken Ashi) already use the conventional order, and indicators with any other number
     * of values are passed through untouched.
     *
     * @param indicatorName The `indicator_info.name` of the series the values belong to.
     * @param values The raw values of a single entry.
     * @returns The values in `[open, high, low, close]` order, or `values` unchanged.
     */
    public static normalizeEntryValues(indicatorName: string | undefined, values: number[]): number[] {
        if (values.length !== 4 || !indicatorName)
            return values;

        if (Chart.stripIndicatorIndex(indicatorName) !== 'OHLC')
            return values;

        return Chart.WASM_OHLC_ORDER.map(index => values[index]);
    }

    /**
     * Series data whose entries have already been reordered by `normalizeSeriesData()`.
     *
     * Reordering is done in place, so it must never run twice on the same data — otherwise the
     * values would be permuted back into the wasm order.
     */
    private static readonly normalizedSeriesData: WeakSet<TesterValuesColumns> = new WeakSet();

    /**
     * Reorders every entry of the given series data into the renderer's value order.
     *
     * Safe to call repeatedly: data that has already been normalized is skipped.
     */
    private static normalizeSeriesData(seriesData: TesterValuesColumns): void {
        if (Chart.normalizedSeriesData.has(seriesData))
            return;

        Chart.normalizedSeriesData.add(seriesData);

        const name = seriesData.indicator_info?.name;

        for (const entry of seriesData.values) {
            const values = Chart.entryValues(entry);

            if (values.length !== 4)
                continue;

            const normalized = Chart.normalizeEntryValues(name, values);

            if (normalized === values)
                continue;

            // The wasm layer hands us a plain JS array, so it can be rewritten in place.
            for (let i = 0; i < normalized.length; i++)
                values[i] = normalized[i];
        }
    }

    /**
     * Infers the number of decimal digits to use for prices when the indicator does not report a
     * usable `symbol_digits` (the wasm build currently returns 0 for it).
     *
     * The guess is based on the price magnitude, which is what distinguishes the usual forex
     * quoting conventions: 1.09580 (5 digits), 151.234 (3 digits).
     */
    public static inferPriceDigits(maxAbsPrice: number): number {
        if (!Number.isFinite(maxAbsPrice) || maxAbsPrice <= 0)
            return 5;

        if (maxAbsPrice >= 1000)
            return 2;

        if (maxAbsPrice >= 100)
            return 3;

        if (maxAbsPrice >= 10)
            return 4;

        return 5;
    }

    /**
     * Yields integer step sizes (in points) that read well as price differences: 1, 2, 5, 10, 15,
     * 20, 25, 50, 100, 150, ... — never smaller than `minPoints`.
     */
    public static *niceStepsInPoints(minPoints: number): Generator<number> {
        const mantissas = [1, 1.5, 2, 2.5, 5];

        for (let power = 1; power < 1e15; power *= 10) {
            for (const mantissa of mantissas) {
                const value = mantissa * power;

                if (Number.isInteger(value) && value >= minPoints)
                    yield value;
            }
        }
    }

    /**
     * Pushes the current data window (starting at barsStartIndex) to every series.
     */
    public refreshSeriesData(): void {
        for (let i = 0; i < this.series.length; i++) {
            this.series[i].setIndex(i);
            this.series[i].updateGraphics();
        }
    }

    /**
     * Removes a series from the chart.
     *
     * @param series The series to remove.
     */
    public removeSeries(series: Series): void {
        const index = this.series.indexOf(series);

        if (index === -1) {
            console.warn('Series is not part of the chart.');
            return;
        }

        this.series.splice(index, 1);
        this.remove(series);

        // The series may have been the last one of its pane, so the panes have to be re-synced.
        this.assignSeriesToPanes();
    }
    
    /**
     * Number of bars covered by the dataset.
     *
     * The count comes from the timeline, i.e. from the series running on the chart's own
     * time-frame. Series have different lengths: an MA only produces values once it has enough
     * history, so it starts later than the OHLC series, and an indicator that overrides the
     * time-frame may have far more (or fewer) entries than the chart has bars. Neither can be used
     * as the chart-wide bar count or as the baseline for scrolling and windowing.
     */
    public getNumBars(): number {
        if (this.timeline)
            return this.timeline.length;

        if (this.data)
            return Chart.getDataLength(this.data);

        if (this.series.length === 0)
            return 0;

        return this.series[0].bars.length;
    }

    /**
     * Number of entries in the longest series of the given dataset.
     */
    public static getDataLength(data: TesterValuesColumns[] | null): number {
        let length = 0;

        for (const seriesData of data ?? []) {
            const seriesLength = seriesData.values?.length ?? 0;

            if (seriesLength > length)
                length = seriesLength;
        }

        return length;
    }

    /**
     * The dataset index of the entry a given series row belongs to, or -1 when the row's timestamp
     * is not part of the timeline.
     *
     * Rows are positioned by timestamp rather than by array offset: an MA series starts later than
     * the OHLC series, so its row 0 must land on the bar it actually belongs to.
     */
    public datasetIndexFor(seriesData: TesterValuesColumns, rowIndex: number): number {
        const row = seriesData.values?.[rowIndex];

        if (!row || !this.timeline)
            return -1;

        const timeMs = Number(row.timestamp) * 1000;

        if (!Number.isFinite(timeMs))
            return -1;

        const index = Chart.binarySearchTime(this.timeline, timeMs);

        if (index >= 0)
            return index;

        // Timestamp sits between two bars — snap it to the nearest one.
        const insertionPoint = ~index;

        if (insertionPoint === 0)
            return 0;

        if (insertionPoint >= this.timeline.length)
            return this.timeline.length - 1;

        const before = this.timeline[insertionPoint - 1];
        const after = this.timeline[insertionPoint];

        return timeMs - before <= after - timeMs ? insertionPoint - 1 : insertionPoint;
    }

    /**
     * Finds `timeMs` in a sorted array of timestamps.
     *
     * @returns The index of the matching entry, or `-(insertionPoint) - 1` when absent.
     */
    private static binarySearchTime(times: number[], timeMs: number): number {
        let low = 0;
        let high = times.length - 1;

        while (low <= high) {
            const mid = (low + high) >> 1;
            const value = times[mid];

            if (value === timeMs)
                return mid;

            if (value < timeMs)
                low = mid + 1;
            else
                high = mid - 1;
        }

        return -(low) - 1;
    }

    /**
     * Timestamp (ms) of the dataset bar at the given dataset index, or 0 when unknown.
     */
    public timeAtIndex(datasetIndex: number): number {
        return this.timeline && datasetIndex >= 0 && datasetIndex < this.timeline.length
            ? this.timeline[datasetIndex]
            : 0;
    }

    /**
     * Duration of one bar in ms (the smallest real gap in the timeline, so weekend gaps are
     * ignored), or 0 when unknown.
     */
    public get barDurationMs(): number {
        if (this._barDurationMs !== null)
            return this._barDurationMs;

        const times = this.timeline;

        if (!times || times.length < 2)
            return 0;

        let min = Infinity;

        for (let i = 1; i < Math.min(times.length, 500); i++) {
            const diff = times[i] - times[i - 1];

            if (diff >= 1000 && diff < min)
                min = diff;
        }

        this._barDurationMs = Number.isFinite(min) ? min : 0;

        return this._barDurationMs;
    }

    private _barDurationMs: number | null = null;

    /**
     * Converts a timestamp (ms) into a fractional dataset index. Times outside the data are
     * extrapolated using the bar duration, so they may be negative or past the last bar.
     * Returns null when there is no timeline.
     */
    public fractionalIndexAtTime(timeMs: number): number | null {
        const times = this.timeline;
        const barMs = this.barDurationMs;

        if (!times || times.length === 0 || barMs <= 0)
            return null;

        const last = times.length - 1;

        if (timeMs <= times[0])
            return (timeMs - times[0]) / barMs;

        if (timeMs >= times[last])
            return last + (timeMs - times[last]) / barMs;

        let low = 0;
        let high = last;

        // Invariant: times[low] <= timeMs < times[high].
        while (high - low > 1) {
            const mid = (low + high) >> 1;

            if (times[mid] <= timeMs)
                low = mid;
            else
                high = mid;
        }

        return low + (timeMs - times[low]) / (times[high] - times[low]);
    }

    /**
     * Converts a fractional dataset index into a timestamp (ms), extrapolating outside the data.
     * Returns null when there is no timeline.
     */
    public timeAtFractionalIndex(index: number): number | null {
        const times = this.timeline;
        const barMs = this.barDurationMs;

        if (!times || times.length === 0 || barMs <= 0)
            return null;

        const last = times.length - 1;

        if (index <= 0)
            return times[0] + index * barMs;

        if (index >= last)
            return times[last] + (index - last) * barMs;

        const low = Math.floor(index);

        return times[low] + (index - low) * (times[low + 1] - times[low]);
    }

    /**
     * Returns the window of dataset indices to show: `[startIndex, endIndexExclusive)`.
     *
     * The scroll position is expressed in bars of the timeline, so the window is simply the slice
     * of the longest series. Series that do not cover a bar simply have no data there.
     */
    public getDataWindow(): [number, number] {
        const total = this.getNumBars();
        const numBars = Math.max(0, this.numBarsVisible);
        const start = Math.max(0, Math.min(this.startIndex, total));

        return [start, Math.min(start + numBars, total)];
    }

    /**
     * Timestamp (ms) of every dataset index, built from the series that defines the chart's bars.
     *
     * The anchor is the series running on the chart's own time-frame, because that is what the
     * bars represent. Indicators may override the time-frame, so a finer one (e.g. an M1 MA on an
     * H1 chart) would otherwise provide far more entries than the chart has bars. When no series
     * matches the chart's time-frame, the longest series is used — that is the one covering the
     * whole history, since shorter ones (e.g. an MA, which needs `period` bars before its first
     * value) start later and would place the timeline at the wrong offset.
     */
    private timeline: number[] | null = null;

    /**
     * Rebuilds the timeline from the dataset. Called whenever new data is set.
     *
     * @param timeframe Time-frame of the chart's bars, as an `ENUM_TIMEFRAMES` value, or
     * `undefined` to anchor the timeline on the longest series.
     */
    private buildTimeline(timeframe?: number): void {
        this.timeline = null;
        this._barDurationMs = null;

        if (!this.data || this.data.length === 0)
            return;

        let anchor: TesterValuesColumns | null = null;

        if (timeframe !== undefined) {
            for (const seriesData of this.data) {
                if (seriesData.indicator_info?.tf !== timeframe)
                    continue;

                if ((seriesData.values?.length ?? 0) === 0)
                    continue;

                if (!anchor || (seriesData.values?.length ?? 0) > (anchor.values?.length ?? 0))
                    anchor = seriesData;
            }
        }

        if (!anchor) {
            for (const seriesData of this.data) {
                const length = seriesData.values?.length ?? 0;

                if (length === 0)
                    continue;

                if (!anchor || length > (anchor.values?.length ?? 0))
                    anchor = seriesData;
            }
        }

        if (!anchor)
            return;

        const times: number[] = [];

        for (const entry of anchor.values) {
            const timeMs = Number(entry.timestamp) * 1000;

            times.push(Number.isFinite(timeMs) ? timeMs : 0);
        }

        // A timeline must be strictly increasing for the binary search to work.
        for (let i = 1; i < times.length; i++) {
            if (times[i] <= times[i - 1])
                times[i] = times[i - 1] + 1;
        }

        this.timeline = times;
    }

    /**
     * Gets the OHLC (Open, High, Low, Close) values of the chart. This will be calculated based on the series and bars in the chart.
     * 
     * @returns An object containing the OHLC values.
     */
    public getOHLC(): { o: number, h: number, l: number, c: number } {
        if (this.cachedOHLC !== null)
            return this.cachedOHLC;

        let o: number | null = null;
        let h: number | null = null;
        let l: number | null = null;
        let c: number | null = null;

        if (this.data !== null) {
            // Scan the full dataset so the OHLC range covers all bars, not just the visible window.
            for (let i = 0; i < this.data.length; i++) {
                for (const entry of this.data[i].values) {
                    const values = Chart.entryValues(entry);

                    if (values.length == 4) {
                        if (o === null || values[0] < o)
                            o = values[0];

                        if (h === null || values[1] > h)
                            h = values[1];

                        if (l === null || values[2] < l)
                            l = values[2];
                        
                        if (c === null || values[3] > c)
                            c = values[3];
                    }
                    else if (values.length > 0) {
                        // Calculating OHLC from the first item of entry.values.
                        const value = values[0];

                        if (o === null || value < o)
                            o = value;

                        if (h === null || value > h)
                            h = value;

                        if (l === null || value < l)
                            l = value;

                        if (c === null || value > c)
                            c = value;
                    }
                }
            }
        } else {
            // Fallback: no data available, set OHLC to zero.
            o = 0;
            h = 0;
            l = 0;
            c = 0;
        }

        this.cachedOHLC = { o: o ?? 0, h: h ?? 0, l: l ?? 0, c: c ?? 0 };

        return this.cachedOHLC;
    }

    /**
     * Gets the bounding box of the chart. The vertical extent covers every pane, including the
     * ones that were dragged out of the stack, and never depends on the data — indicator values
     * are mapped into their pane instead.
     *
     * The chart is flat (2D): it has no depth, so the box spans z = 0 only.
     * 
     * @returns The bounding box of the chart.
     */
    public getBBox(): Gfx.Box3 {
        if (!this.invalidatedBBox)
            return this.bbox!;

        const bbox = new Gfx.Box3();

        // Vertical extent is fixed and starts at y = 0.
        bbox.expandByPoint(new Gfx.Vector3(0, 0, 0));
        bbox.expandByPoint(new Gfx.Vector3(0, this.chartHeight, 0));

        // Horizontal extent — chart is centered at x=0 so bars and grid lines align. The width is
        // derived from the *initial* bar count, so it does not change when the chart is zoomed:
        // zooming only changes how many bars fit into the same world-space width.
        const chartWidth = this.numInitialBars * (this.barWidth + this.barSpacing);
        bbox.expandByPoint(new Gfx.Vector3(-chartWidth / 2, 0, 0));
        bbox.expandByPoint(new Gfx.Vector3( chartWidth / 2, 0, 0));

        // A detached pane can sit anywhere, so the box has to grow to cover it — otherwise the
        // camera framing and the pane hit-testing would ignore it.
        for (const pane of this.panes) {
            if (!pane.detached)
                continue;

            const paneBox = pane.getBBox();

            bbox.expandByPoint(new Gfx.Vector3(paneBox.min.x, paneBox.min.y, 0));
            bbox.expandByPoint(new Gfx.Vector3(paneBox.max.x, paneBox.max.y, 0));
        }

        this.bbox = bbox;
        this.invalidatedBBox = false;

        return bbox;
    }

    /**
     * Scrolls the chart to the specified position.
     * 
     * @param x The target horizontal scroll position.
     * @param y The target vertical scroll position of the pane being scrolled, or `undefined` to
     * leave the vertical scroll untouched.
     * @param snap When true the current scroll position jumps to the target immediately instead of
     * being interpolated towards it. Used by zooming, where a lagging scroll would make the chart
     * slide after the zoom has already been applied.
     * @param pane The pane to scroll vertically. When omitted the pane is resolved from the pointer
     * (see `getVerticalScrollPane()`); pass `null` to leave the vertical scroll untouched. A drag
     * passes the pane it started in, so the target cannot change while the pointer moves.
     */
    public scrollTo(x: number, y?: number, snap: boolean = false, pane?: ChartPane | null): void {
        this.targetScrollX = Math.max(0, Math.min(x, this.getMaxScrollX()));

        if (snap)
            this.scrollX = this.targetScrollX;

        if (y === undefined)
            return;

        // Vertical scrolling belongs to a single pane, so it is applied to the hovered one.
        const target = pane === undefined ? this.getVerticalScrollPane() : pane;

        target?.scrollTo(y, snap);
    }

    /**
     * Returns the pane vertical scrolling should be applied to, or `null` when there is none.
     *
     * The hovered pane wins, so dragging inside one grid never moves the others. When the pointer
     * is not over any grid (e.g. in the gap between two of them) the price pane is used, but only
     * while it is still part of the stack: a detached pane must never scroll just because the
     * pointer happened to be outside of every grid.
     */
    public getVerticalScrollPane(): ChartPane | null {
        if (this.hoveredPane)
            return this.hoveredPane;

        if (!this.pricePane.detached)
            return this.pricePane;

        return this.panes.find(pane => !pane.detached) ?? null;
    }

    private static readonly TRAILING_BARS = 2;

    private getMaxScrollX(): number {
        const dataLength = this.getNumBars();
        // Bars are placed at (index + 1) steps and fade out at the right edge, so the last bar would
        // sit exactly on the edge and be invisible. Allow scrolling a couple of bars past the data.
        const maxStartIndex = Math.max(0, dataLength - this.numBarsVisible + Chart.TRAILING_BARS);

        return maxStartIndex * this.worldPerBar;
    }

    /**
     * Scrolls the chart by the specified offset.
     * 
     * @param x The horizontal scroll offset.
     * @param y The vertical scroll offset of the pane being scrolled, or `undefined` to leave the
     * vertical scroll untouched.
     */
    public scrollBy(x: number, y?: number): void {
        const pane = this.getVerticalScrollPane();

        this.scrollTo(this.targetScrollX + x, y === undefined ? undefined : (pane?.targetScrollY ?? 0) + y);
    }

    /**
     * Called per frame to update the scroll position of the chart.
     */
    public updateScroll(): void {
        const maxScrollX = this.getMaxScrollX();
        this.targetScrollX = Math.max(0, Math.min(this.targetScrollX, maxScrollX));

        // Slowly interpolate the scroll position towards the target to create smooth scrolling.
        this.scrollX += (this.targetScrollX - this.scrollX) * 0.1;
        this.scrollX = Math.max(0, Math.min(this.scrollX, maxScrollX));

        // Every pane scrolls vertically on its own, so a pane that cannot scroll (a range pane)
        // simply stays put instead of following the price pane.
        for (const pane of this.panes) {
            if (!pane.canScrollVertically)
                pane.targetScrollY = 0;

            pane.scrollY = pane.targetScrollY;
        }

        // Calculating index of the bar that should be displayed on the left side of the chart. We take into consideration zoom level.
        let barIndex = Math.floor(this.scrollX / this.worldPerBar);

        this.startIndex = barIndex;

        let shiftedPositionX = this.scrollX % this.worldPerBar;

        for (const series of this.series) {
            // A detached pane can be moved horizontally as well, so its series follow the pane's
            // own X offset. A stacked pane has no offset, so the series stay aligned with the
            // chart's bar grid.
            const paneOffsetX = series.pane?.detached ? series.pane.detachedX : 0;

            // The bar grid is always centered on the chart's own width. `chartWidth` comes from the
            // bounding box, which grows to cover detached panes, so it must not be used here —
            // doing so shifted the series by half of the detached pane's offset as well.
            series.position.x = -this.baseChartWidth / 2 - shiftedPositionX + paneOffsetX;
            // Every series is offset by its pane's current vertical position and its pane's own
            // vertical scroll, so the panes stack up, scroll independently, and follow a pane that
            // was dragged out of the stack.
            series.position.y = (series.pane?.gridY ?? 0) + (series.pane?.scrollY ?? 0);
        }

        // The hovered-column guide is positioned from the series offset, so it has to follow the
        // scroll as well.
        this.updateHoverColumn();

        this.refreshSeriesData();
    }

    /**
     * Frame id (see Renderer.frameId) at which updateScroll() was last run, used to avoid
     * redoing that work when updateMatrixWorld() is invoked multiple times within the same
     * real frame (e.g. by SSAA's multiple internal render() calls).
     */
    private lastUpdatedFrameId: number = -1;

    /**
     * @inheritDoc
     */
    public override updateMatrixWorld(force?: boolean): void {
        if (Renderer.frameId !== this.lastUpdatedFrameId) {
            this.lastUpdatedFrameId = Renderer.frameId;
            this.updateScroll();
            this.updateLabels();
        }

        super.updateMatrixWorld(force);
    }

    /**
     * Creates a TesterValuesColumns object populated with 10 000 randomised OHLC bars,
     * each bar 1 minute apart. The open price of every bar equals the close of the
     * previous bar so the series forms a continuous price walk.
     *
     * @returns A TesterValuesColumns instance with mock indicator data.
     */
    public static randomizeData(): TesterValuesColumns {
        const COUNT = 10_000;
        const startTimeSec = Math.floor(Date.now() / 1000);
        const MIN_PRICE = 0.1;
        const MAX_PRICE = 0.7;

        const values: IndicatorDataEntry[] = [];
        let prevClose = MIN_PRICE + Math.random() * (MAX_PRICE - MIN_PRICE);

        for (let i = 0; i < COUNT; i++) {
            const timestamp = BigInt(startTimeSec + i * 60);
            const open  = prevClose;
            const wick  = Math.random() * 0.005;          // max wick extent
            const body  = (Math.random() - 0.5) * 0.1;  // body direction & size
            let close = open + body;
            
            // Clamp close to stay within [MIN_PRICE, MAX_PRICE]
            close = Math.max(MIN_PRICE, Math.min(MAX_PRICE, close));
            
            const high  = Math.max(open, close) + wick;
            const low   = Math.min(open, close) - wick;

            prevClose = close;

            // Plain object that duck-types IndicatorDataEntry.
            // Only the fields/methods consumed by updateBarsFromData() are implemented.
            const entry = {
                timestamp,
                flags: 0,
                values: [open, high, low, close],
            } as unknown as IndicatorDataEntry;

            values.push(entry);
        }

        const indicator_info: TesterIndicatorInfo = {
            name:       'Randomized',
            index:      0,
            num_values: 4,
            symbol:     'EURUSD',
            symbol_digits: 5,
            tf:         1,
            value_range: ENUM_IDATA_VALUE_RANGE.IDATA_RANGE_PRICE,
        } as TesterIndicatorInfo;

        return {
            indicator_info,
            // Centre timestamp of the dataset in milliseconds.
            time_ms: (startTimeSec + Math.floor(COUNT / 2) * 60) * 1000,
            values,
        };
    }
}