import { RendererPlugin }          from "../../RendererPlugin";
import { Known }                   from "@shared/api/Known";
import type { RendererRenderPass } from "../../RendererRenderPass";
import * as Gfx from 'three';
import { ObjectPicker } from "../ObjectPicker";
import { Series } from "../../objects/Series";
import { Chart } from "../../objects/Chart";
import { ChartPane } from "../../objects/ChartPane";
import { Button3D } from "../../objects/Button3D";
import { isUiBlockingInput } from "../../isUiBlockingInput";

type ChartHit = {
    series: Series;
    target: { kind: 'bar'; barIndex: number } | { kind: 'point'; barIndex: number; valueIndex: number };
};

// Options for the ChartObjectManipulator plugin.
export interface ChartObjectManipulatorOptions {
    chart?: Chart;
}

/**
 * CameraMovement plugin allows for camera movement and rotation using keyboard and mouse input.
 * - W/A/S/D keys for forward/left/backward/right movement.
 * - Alt + Left Mouse Button for orbit-style rotation.
 * - Middle Mouse Button for panning in world-aligned X/Y axes.
 * - Alt + Both Mouse Buttons for orbit-style panning in camera local space.
 * - Left Mouse Button drag for scrolling the chart horizontally and vertically.
 * - Mouse Wheel for zooming the chart in/out around the cursor.
 */
@Known.class('BuiltIn.ChartObjectManipulator')
export class ChartObjectManipulator extends RendererPlugin<ChartObjectManipulatorOptions>
{
    // Which keys are currently pressed.
    private keysPressed: Record<string, boolean> = {};

    // Whether the Alt key is currently pressed.
    private isAltPressed = false;

    // Whether the Shift key is currently pressed.
    private isShiftPressed = false;

    // Whether the mouse is currently being dragged for object manipulation.
    private isDragging = false;

    // Last mouse X position for panning/scaling.
    private lastMouseX = 0;

    // Last mouse Y position for panning/scaling.
    private lastMouseY = 0;

    // Whether the mouse is currently being dragged for camera panning.
    private isPanning = false;

    // Whether the mouse is currently being dragged for chart scrolling.
    private isScrolling = false;

    /**
     * Pane the current scroll drag moves vertically, or `null` when it moves none.
     *
     * It is resolved once, when the drag starts, and kept for the whole gesture. Re-resolving it
     * on every mousemove made the scroll jump to another grid (or stop entirely) as soon as the
     * pointer crossed a grid boundary or the gap next to a detached pane.
     */
    private _scrollPane: ChartPane | null = null;

    // Vector2 cache.
    private _cacheVector2: Gfx.Vector2 = new Gfx.Vector2();

    private _chartPickObjects: Gfx.Object3D[] = [];

    private _selectedTarget: ChartHit | null = null;

    /** Raycaster used to find the world-space X of the cursor when no bar is picked directly. */
    private _hoverRaycaster: Gfx.Raycaster = new Gfx.Raycaster();

    /** The chart plane the cursor ray is intersected with, rebuilt from the chart's world matrix. */
    private _hoverPlane: Gfx.Plane = new Gfx.Plane(new Gfx.Vector3(0, 0, 1), 0);

    /** Scratch normal used when rebuilding `_hoverPlane`. */
    private _hoverPlaneNormal: Gfx.Vector3 = new Gfx.Vector3();

    /** Scratch point used when rebuilding `_hoverPlane`. */
    private _hoverPlanePoint: Gfx.Vector3 = new Gfx.Vector3();

    /** Scratch vector reused for the ray/plane intersection. */
    private _hoverIntersection: Gfx.Vector3 = new Gfx.Vector3();

    /** Scratch vector reused for the chart-local cursor position. */
    private _hoverLocal: Gfx.Vector3 = new Gfx.Vector3();

    // Global bar index (barsStartIndex + series-local index) of the selected bar, or -1 if none.
    private _selectedGlobalBarIndex: number = -1;

    /** Button the pointer is currently over, or `null` when it is over none. */
    private _hoveredButton: Button3D | null = null;

    /** Pane whose title strip is currently being dragged, or `null`. */
    private _draggedPane: ChartPane | null = null;

    /** Pane whose title strip is currently hovered, or `null`. */
    private _hoveredDragPane: ChartPane | null = null;

    /** Chart-local position of the cursor when the pane drag started. */
    private _dragStartLocal: Gfx.Vector3 = new Gfx.Vector3();

    /** Chart-local position of the dragged pane when the drag started. */
    private _dragStartPane: { x: number; y: number } = { x: 0, y: 0 };

    /** Index the dragged pane would be attached at, or `null` when it would stay detached. */
    private _attachIndex: number | null = null;

    /**
     * Chart-local position of the dragged pane's bottom-left corner while it is being dragged.
     *
     * A stacked pane stays in place during the drag, so this is where the ghost is drawn and where
     * the pane ends up when it is dropped away from the stack.
     */
    private _ghostPosition: { x: number; y: number } = { x: 0, y: 0 };

    /** Tooltip element showing the title of the hovered button. */
    private _buttonTooltip: HTMLDivElement = document.createElement('div');

    /** Whether the button tooltip has been attached to the document. */
    private _buttonTooltipAttached: boolean = false;

    // Stable listener references so unmounted() can remove exactly what mounted() added.
    private readonly onKeyDown = (e: KeyboardEvent): void => this.handleKeyDown(e);
    private readonly onKeyUp = (e: KeyboardEvent): void => this.handleKeyUp(e);
    private readonly onMouseDown = (e: MouseEvent): void => this.handleMouseDown(e);
    private readonly onMouseMove = (e: MouseEvent): void => this.handleMouseMove(e);
    private readonly onMouseUp = (e: MouseEvent): void => this.handleMouseUp(e);
    private readonly onBlur = (): void => this.handleBlur();
    private readonly onMouseLeave = (): void => this.handleMouseLeave();
    private readonly onWheel = (e: WheelEvent): void => this.handleWheel(e);

    /** Moves the button tooltip next to the mouse cursor. */
    private positionButtonTooltip = (event: MouseEvent): void => {
        this._buttonTooltip.style.left = `${event.pageX + 12}px`;
        this._buttonTooltip.style.top = `${event.pageY + 12}px`;
    };

    /**
     * Returns every 3D button of the chart, so they can be picked before the chart geometry.
     */
    private getChartButtons(chart: Chart): Button3D[] {
        const buttons: Button3D[] = [];

        for (const pane of chart.panes) {
            if (pane.closeButton.visible)
                buttons.push(pane.closeButton);

            if (pane.addGridButton.visible)
                buttons.push(pane.addGridButton);
        }

        return buttons;
    }

    /**
     * Updates which title strip is outlined as grabbable.
     *
     * The drag handle itself is invisible, so the outline is what tells the user the grid can be
     * grabbed and moved.
     */
    private updateHoveredDragHandle(pane: ChartPane | null): void {
        if (this._hoveredDragPane === pane)
            return;

        this._hoveredDragPane?.setDragHandleHovered(false);
        this._hoveredDragPane = pane;
        pane?.setDragHandleHovered(true);
    }

    /**
     * Finds the pane whose title strip is under the cursor, or `null` when there is none.
     *
     * The title strip is the invisible `dragHandle` quad above each grid, so dragging it detaches
     * the pane from the stack.
     */
    private findPaneDragHandle(objectPicker: ObjectPicker, viewportPosition: Gfx.Vector2): ChartPane | null {
        const chart = this.options.chart;

        if (!chart)
            return null;

        const handles = chart.panes.map(pane => pane.dragHandle);
        const intersections = objectPicker.pick(this.scene!, this.camera!, viewportPosition, Gfx.Mesh, handles) ?? [];

        for (const intersection of intersections) {
            const pane = intersection.object.userData?.pane;

            if (pane instanceof ChartPane)
                return pane;
        }

        return null;
    }

    /**
     * Starts dragging a pane by its title strip.
     *
     * A stacked pane stays exactly where it is while it is dragged: only a ghost outline follows
     * the cursor, so the stack never jumps around. A pane that is already detached is moved
     * directly, because it is not part of the stack any more.
     */
    private startPaneDrag(pane: ChartPane, viewportPosition: Gfx.Vector2): void {
        const chart = this.options.chart;
        const local = this.getChartLocalPoint(viewportPosition);

        if (!chart || !local)
            return;

        this._draggedPane = pane;
        this._dragStartLocal.copy(local);
        // The pane's grid origin is its horizontal center and its bottom edge. A stacked pane sits
        // at x = 0 and y = offsetY; a detached one keeps its own position.
        this._dragStartPane = {
            x: pane.detached ? pane.detachedX : 0,
            y: pane.detached ? pane.detachedY : pane.offsetY,
        };
        this._attachIndex = null;

        // A stacked pane keeps its place; the ghost shows where it would land.
        if (!pane.detached) {
            this._ghostPosition = { ...this._dragStartPane };
            chart.setDragGhost(this._ghostPosition.x, this._ghostPosition.y);
            return;
        }

        pane.detach();
        chart.layoutPanes();
    }

    /**
     * Moves the dragged pane and previews where it would be attached.
     */
    private updatePaneDrag(viewportPosition: Gfx.Vector2): void {
        const chart = this.options.chart;
        const pane = this._draggedPane;
        const local = this.getChartLocalPoint(viewportPosition);

        if (!chart || !pane || !local)
            return;

        // The pane (or its ghost) shifts with the cursor by the same delta the cursor moved since
        // the drag started, so it keeps the offset at which it was grabbed instead of jumping to
        // center on the pointer.
        const nextX = this._dragStartPane.x + (local.x - this._dragStartLocal.x);
        const nextY = this._dragStartPane.y + (local.y - this._dragStartLocal.y);

        // A detached pane follows the cursor directly.
        if (pane.detached) {
            pane.detachedX = nextX;
            pane.detachedY = nextY;

            pane.grid.position.set(pane.detachedX, pane.detachedY, 0);

            // The pane moved, so the chart's bounding box (which covers detached panes) is stale.
            chart.invalidatedBBox = true;

            this._ghostPosition = { x: pane.detachedX, y: pane.detachedY };
        }
        else {
            // A stacked pane stays put; only the ghost follows the cursor.
            this._ghostPosition = { x: nextX, y: nextY };

            chart.setDragGhost(this._ghostPosition.x, this._ghostPosition.y);
        }

        // Preview the attach position: a green line between the grids, or nothing when the pane is
        // too far from the stack and would stay detached.
        const index = chart.getAttachIndexAt(local.x, local.y);

        this._attachIndex = index;
        chart.setDropLine(index === null ? null : chart.getAttachLineY(index));
    }

    /**
     * Finishes a pane drag, attaching the pane when it was dropped near the stack.
     */
    private endPaneDrag(): void {
        const chart = this.options.chart;
        const pane = this._draggedPane;
        const index = this._attachIndex;
        const ghostPosition = { ...this._ghostPosition };

        this._draggedPane = null;
        this._attachIndex = null;

        chart?.setDropLine(null);
        chart?.setDragGhost(null);

        if (!chart || !pane)
            return;

        if (index === null) {
            // Dropped away from the stack, so the pane leaves it and stays where the ghost was.
            // `detach()` resets the position to the pane's stacked place, so it is applied first
            // and the ghost position is written afterwards.
            if (!pane.detached)
                pane.detach();

            pane.detachedX = ghostPosition.x;
            pane.detachedY = ghostPosition.y;

            chart.invalidatedBBox = true;

            chart.layoutPanes();
            chart.refreshSeriesData();
            return;
        }

        chart.attachPaneAt(pane, index);
    }

    /**
     * Finds the 3D button under the cursor, or `null` when there is none.
     *
     * Buttons are picked before the chart geometry, so clicking one never selects a bar behind it.
     */
    private findButtonHit(objectPicker: ObjectPicker, viewportPosition: Gfx.Vector2): Button3D | null {
        const chart = this.options.chart;

        if (!chart)
            return null;

        const buttons = this.getChartButtons(chart);

        if (buttons.length === 0)
            return null;

        // A button is a group, and the raycaster does not descend into a group's children when it
        // is given an explicit list, so the meshes are picked and resolved back to their button.
        const meshes: Gfx.Mesh[] = [];

        for (const button of buttons)
            meshes.push(...button.getPickMeshes());

        const intersections = objectPicker.pick(this.scene!, this.camera!, viewportPosition, Gfx.Mesh, meshes) ?? [];

        for (const intersection of intersections) {
            const button = intersection.object.userData?.button;

            if (button instanceof Button3D)
                return button;
        }

        return null;
    }

    /**
     * Updates which button is hovered and shows its tooltip.
     */
    private updateHoveredButton(button: Button3D | null, event: MouseEvent): void {
        if (this._hoveredButton === button) {
            if (button)
                this.positionButtonTooltip(event);

            return;
        }

        this._hoveredButton?.setHovered(false);
        this._hoveredButton = button;
        button?.setHovered(true);

        if (!button || !button.title) {
            this._buttonTooltip.style.display = 'none';
            return;
        }

        if (!this._buttonTooltipAttached) {
            this._buttonTooltip.classList.add('chart-tooltip');
            document.body.appendChild(this._buttonTooltip);
            document.addEventListener('mousemove', this.positionButtonTooltip);
            this._buttonTooltipAttached = true;
        }

        this._buttonTooltip.textContent = button.title;
        this._buttonTooltip.style.display = 'block';
        this.positionButtonTooltip(event);
    }

    /**
     * Hides the button tooltip and clears the hover state of the hovered button.
     */
    private clearHoveredButton(): void {
        this._hoveredButton?.setHovered(false);
        this._hoveredButton = null;
        this._buttonTooltip.style.display = 'none';
    }

    /**
     * Creates a new ChartObjectManipulator plugin.
     * @param rendererPass The render pass that this plugin is attached to.
     * @param options Optional configuration options for chart object manipulation.
     */
    public constructor(rendererPass: RendererRenderPass, options: ChartObjectManipulatorOptions)
    {
        super(rendererPass, options);
    }

    public setCurrentChart(chart: Chart): void {
        // The previous chart must not keep reporting a hovered bar once it is no longer current.
        this.options.chart?.setHoveredBarIndex(-1);

        this.options.chart = chart;

        if (this.options.chart) {
            this.options.chart.onDataSet = () => {
                // The zoom setter keeps `numBarsVisible` in sync with the zoom level, so new data
                // only needs the camera re-centred.
                this.centerCameraOnChart();
            }
        }
    }

    /** The chart the plugin currently manipulates, or `undefined` when none is set. */
    public getCurrentChart(): Chart | undefined {
        return this.options.chart;
    }

    /**
     * @inheritdoc
     */
    public override mounted(canvas: HTMLCanvasElement): void {
        window.addEventListener('keydown', this.onKeyDown);
        window.addEventListener('keyup', this.onKeyUp);
        canvas.addEventListener('mousedown', this.onMouseDown);
        window.addEventListener('mousemove', this.onMouseMove);
        window.addEventListener('mouseup', this.onMouseUp);
        window.addEventListener('blur', this.onBlur);
        canvas.addEventListener('mouseleave', this.onMouseLeave);
        canvas.addEventListener('wheel', this.onWheel, { passive: false });
    }

    /**
     * @inheritdoc
     */
    public override unmounted(canvas: HTMLCanvasElement): void {
        window.removeEventListener('keydown', this.onKeyDown);
        window.removeEventListener('keyup', this.onKeyUp);
        canvas.removeEventListener('mousedown', this.onMouseDown);
        window.removeEventListener('mousemove', this.onMouseMove);
        window.removeEventListener('mouseup', this.onMouseUp);
        window.removeEventListener('blur', this.onBlur);
        canvas.removeEventListener('mouseleave', this.onMouseLeave);
        canvas.removeEventListener('wheel', this.onWheel);

        document.removeEventListener('mousemove', this.positionButtonTooltip);
        this._buttonTooltip.remove();
        this._buttonTooltipAttached = false;
        this.clearHoveredButton();
    }

    /**
     * @inheritdoc
     */
    public override update(renderPass: RendererRenderPass): void {
    }

    /**
     * @inheritdoc
     */
    public override onChangeViewport(): void {
    }

    /**
     * Resets all bar hover and selection states across every series in the scene.
     * Must be called before any pick operation to ensure only one bar is highlighted at a time.
     */
    public centerCameraOnChart(): void {
        if (!this.camera || !this.options.chart) {
            console.warn("Cannot center camera on chart: camera or chart is not available.");
            return;
        }

        const bbox = this.options.chart.getBBox();
        const centerX = (bbox.min.x + bbox.max.x) / 2;

        // The 3D buttons sit outside of the chart's own box — the close button above the top-most
        // grid and the "Add grid" button under the bottom-most one — so the framing has to cover
        // them as well, otherwise they end up clipped by the viewport edge.
        const content = this.getContentBounds(this.options.chart);
        const centerY = (content.min.y + content.max.y) / 2;

        // The chart grows downwards as grids are added, so the camera has to back off far enough
        // for the whole stack to fit. The distance is derived from the content's height and the
        // camera's vertical field of view, with a small margin so the outermost grid is not
        // clipped by the viewport edge.
        const contentHeight = Math.max(content.max.y - content.min.y, 0.0001);
        const fovRadians = this.camera.native instanceof Gfx.PerspectiveCamera
            ? this.camera.native.fov * Math.PI / 180
            : Math.PI / 3;
        const distance = contentHeight / (2 * Math.tan(fovRadians / 2)) * 1.3;

        // The camera sits in front of the chart (positive Z) and looks back at its plane, so the
        // whole stack of grids is in view no matter how many there are.
        //
        // The rotation is set explicitly instead of using `lookAt()`: `Camera` is an `Object3D`
        // wrapper around the native camera, so `lookAt()` would apply the *object* convention
        // (+Z towards the target) and end up pointing the native camera away from the chart.
        this.camera.position.set(centerX, centerY, distance);
        this.camera.rotation.set(0, 0, 0);

        console.log("Centered camera on chart:", this.options.chart, bbox);
    }

    /**
     * Returns the vertical extent the camera has to frame: the chart's own box plus the 3D buttons
     * that sit above and below it.
     */
    private getContentBounds(chart: Chart): Gfx.Box3 {
        const bounds = chart.getBBox().clone();

        for (const pane of chart.panes) {
            for (const button of [pane.closeButton, pane.addGridButton]) {
                if (!button.visible)
                    continue;

                // The buttons are children of the pane's grid, so their position is pane-local.
                const halfHeight = button.height / 2;
                const center = pane.offsetY + button.position.y;

                bounds.expandByPoint(new Gfx.Vector3(0, center - halfHeight, 0));
                bounds.expandByPoint(new Gfx.Vector3(0, center + halfHeight, 0));
            }
        }

        return bounds;
    }

    // Re-applies _selectedGlobalBarIndex to the current bar window after a scroll.
    private _restoreSelection(): void {
        // @todo
        return;

        for (const child of this.scene?.children ?? []) {
            if (!(child instanceof Chart)) continue;
            for (const series of child.bars) {
                for (let b = 0; b < series.chart.numBars; b++) {
                    const globalIdx = child.scrollX + b;
                    series.bars[b].selected = (globalIdx === this._selectedGlobalBarIndex);
                }
                series.updateColors();
            }
        }
    }

    private resetAllBarStates(): void {
        // @todo
        return;

        for (const child of this.scene?.children ?? []) {
            if (child instanceof Series) {
                for (const bar of child.bars) {
                    bar.selected = false;
                    bar.hovered = false;
                }
                child.updateColors();
            } else if (child instanceof Chart) {
                for (const series of child.bars) {
                    for (const bar of series.bars) {
                        bar.selected = false;
                        bar.hovered = false;
                    }
                    series.updateColors();
                }
            }
        }
    }

    /**
     * Clears the hovered column of every series of the current chart.
     *
     * Hover is chart-wide (see `Chart.setHoveredBarIndex`), so every series has to be reset rather
     * than only the one that was picked last.
     */
    private resetHoverStates(): void {
        const chart = this.options.chart;

        if (!chart)
            return;

        for (const series of chart.series)
            series.setHoveredValue(-1, -1);
    }

    /**
     * Intersects the cursor ray with the chart's plane and returns the resulting position in
     * chart-local space.
     *
     * The chart is flat, so the cursor ray is intersected with the chart's own plane. Deriving
     * the plane from the chart's world matrix keeps this correct if the chart is ever moved or
     * rotated in the scene. The matrix is refreshed by the render loop every frame.
     *
     * @returns The chart-local position of the cursor, or `null` when the ray misses the chart plane.
     */
    private getChartLocalPoint(viewportPosition: Gfx.Vector2): Gfx.Vector3 | null {
        const chart = this.options?.chart;
        const camera = this.camera;

        if (!chart || !camera)
            return null;

        this._hoverPlaneNormal.set(0, 0, 1).transformDirection(chart.matrixWorld);
        this._hoverPlanePoint.set(0, 0, 0).applyMatrix4(chart.matrixWorld);
        this._hoverPlane.setFromNormalAndCoplanarPoint(this._hoverPlaneNormal, this._hoverPlanePoint);

        this._hoverRaycaster.setFromCamera(viewportPosition, camera.native);

        if (!this._hoverRaycaster.ray.intersectPlane(this._hoverPlane, this._hoverIntersection))
            return null;

        // The chart may be transformed, so the intersection is converted into chart-local space.
        this._hoverLocal.copy(this._hoverIntersection);
        chart.worldToLocal(this._hoverLocal);

        return this._hoverLocal;
    }

    /**
     * Intersects the cursor ray with the chart's plane and returns the resulting X position in
     * chart-local space.
     *
     * @returns The chart-local X of the cursor, or `null` when the ray misses the chart plane.
     */
    private getChartLocalX(viewportPosition: Gfx.Vector2): number | null {
        return this.getChartLocalPoint(viewportPosition)?.x ?? null;
    }

    /**
     * Resolves which pane of the chart the cursor is over and remembers it on the chart.
     *
     * Vertical scrolling is applied to that pane only, so dragging inside one grid never moves the
     * others. The pane is cleared when the cursor is not over any grid, so the camera rotation can
     * tell an empty-canvas drag from a drag that scrolls a grid.
     *
     * @returns The pane under the cursor, or `null` when the cursor is outside of the chart.
     */
    private updateHoveredPane(viewportPosition: Gfx.Vector2): ChartPane | null {
        const chart = this.options?.chart;

        if (!chart)
            return null;

        const local = this.getChartLocalPoint(viewportPosition);

        if (!local) {
            chart.hoveredPane = null;
            return null;
        }

        const bbox = chart.getBBox();

        if (local.x < bbox.min.x || local.x > bbox.max.x || local.y < bbox.min.y || local.y > bbox.max.y) {
            chart.hoveredPane = null;
            return null;
        }

        // The X position is passed as well, so a detached pane is only hovered inside its own
        // horizontal extent — it can be moved sideways, and its vertical band may overlap a grid
        // that is still in the stack.
        chart.hoveredPane = chart.getPaneAtY(local.y, local.x);

        return chart.hoveredPane;
    }

    /**
     * Returns whether the pointer at the given client position is over one of the chart's grids.
     *
     * The camera rotation uses this to decide whether the left mouse button should rotate the
     * camera (pointer over empty canvas) or scroll the grid under it.
     */
    public isPointerOverGridAt(clientX: number, clientY: number): boolean {
        this._cacheVector2.set(clientX, clientY);

        return this.updateHoveredPane(this.renderer.clientToViewport(this._cacheVector2)) != null;
    }

    /**
     * Returns whether the pointer at the given client position is over any part of the chart that
     * owns the left mouse button.
     *
     * That is the grid itself, the title strip above it (which drags the grid) and the 3D buttons.
     * The camera rotation uses this so a drag that starts on a grid's title strip moves the grid
     * instead of orbiting the camera — the title strip sits above the grid's box, so a plain
     * grid hit-test alone would report empty canvas there.
     */
    public isPointerOverChartAt(clientX: number, clientY: number): boolean {
        this._cacheVector2.set(clientX, clientY);
        const viewportPosition = this.renderer.clientToViewport(this._cacheVector2);

        if (this.updateHoveredPane(viewportPosition) != null)
            return true;

        const objectPicker = this.rendererPass.tryGetPlugin(ObjectPicker);

        if (!objectPicker || !this.scene || !this.camera)
            return false;

        return this.findButtonHit(objectPicker, viewportPosition) != null
            || this.findPaneDragHandle(objectPicker, viewportPosition) != null;
    }

    /**
     * Returns whether the pointer at the given viewport position is over the given pane.
     */
    private isPointerOverPane(pane: ChartPane, viewportPosition: Gfx.Vector2): boolean {
        const local = this.getChartLocalPoint(viewportPosition);

        if (!local)
            return false;

        const box = pane.getBBox();

        return local.x >= box.min.x && local.x <= box.max.x && local.y >= box.min.y && local.y <= box.max.y;
    }

    /**
     * Finds the bar column under the cursor, regardless of whether the cursor is exactly on a
     * drawn bar or value point.
     *
     * The cursor ray is intersected with the chart's plane and the resulting X position is mapped
     * back onto the bar layout, so hovering anywhere over a grid resolves to the nearest bar. This
     * is what lets a single hover report the values of every indicator at that bar, and it also
     * works over a grid that has no indicators attached yet.
     *
     * The bar layout is derived from the chart itself rather than from a series, so an empty grid
     * still resolves a column. A detached pane is offset horizontally, so its own X offset is
     * subtracted before the column is computed.
     *
     * @returns The bar index within the visible window, or -1 when the cursor is outside the chart.
     */
    private findNearestBarIndex(viewportPosition: Gfx.Vector2): number {
        const chart = this.options?.chart;

        if (!chart || !this.camera)
            return -1;

        const local = this.getChartLocalPoint(viewportPosition);

        if (!local)
            return -1;

        // The cursor has to be over one of the grids; the gaps between them and the empty canvas
        // resolve to no column.
        const pane = chart.getPaneAtY(local.y, local.x);

        if (!pane)
            return -1;

        // A stacked pane is matched by Y alone, so the horizontal extent is checked here to keep
        // the guide from appearing while the cursor is beside the grid.
        const paneBox = pane.getBBox();

        if (local.x < paneBox.min.x || local.x > paneBox.max.x)
            return -1;

        const step = chart.worldPerBar;

        if (!Number.isFinite(step) || step <= 0)
            return -1;

        // Bars are laid out at (index + 1) * step in series-local space (see Series.layoutBars()).
        // The series of a pane are offset by the chart's horizontal scroll and, for a detached
        // pane, by the pane's own X offset.
        const paneOffsetX = pane.detached ? pane.detachedX : 0;
        const shiftedPositionX = chart.scrollX % chart.worldPerBar;
        const seriesX = -chart.baseChartWidth / 2 - shiftedPositionX + paneOffsetX;

        const index = Math.round((local.x - seriesX) / step) - 1;

        return index >= 0 && index < chart.numBarsVisible ? index : -1;
    }

    /**
     * World units covered by one screen pixel, per axis.
     *
     * Dragging the chart has to move it by the same distance the pointer travelled on screen, so
     * the pixel delta of a drag is converted into world units with this. The values are derived
     * from the chart's projected size, so they stay correct if the camera or the viewport changes.
     */
    private getWorldPerPixel(): { x: number; y: number } {
        const chart = this.options.chart;
        const camera = this.camera;
        const fallback = { x: 0.002, y: 0.002 };

        if (!chart || !camera)
            return fallback;

        const canvas = this.renderer.native.domElement;
        const width = canvas.clientWidth;
        const height = canvas.clientHeight;

        if (width <= 0 || height <= 0)
            return fallback;

        const bbox = chart.getBBox();
        const project = (x: number, y: number): Gfx.Vector3 =>
            new Gfx.Vector3(x, y, 0).applyMatrix4(chart.matrixWorld).project(camera.native);

        const left = project(bbox.min.x, bbox.min.y);
        const right = project(bbox.max.x, bbox.min.y);
        const top = project(bbox.min.x, bbox.max.y);

        // NDC spans -1..1, i.e. two units across the whole viewport.
        const pixelWidth = Math.abs(right.x - left.x) / 2 * width;
        const pixelHeight = Math.abs(top.y - left.y) / 2 * height;

        return {
            x: pixelWidth > 0 ? chart.chartWidth / pixelWidth : fallback.x,
            y: pixelHeight > 0 ? chart.chartHeight / pixelHeight : fallback.y,
        };
    }

    /**
     * Resets all bar selection states across every series in the scene.
     * Must be called before a selection pick operation to ensure a clean slate.
     */
    private resetSelectionStates(): void {
        const previous = this._selectedTarget;
        this._selectedTarget = null;
        if (previous) {
            if (previous.target.kind === 'bar') {
                const bar = previous.series.bars[previous.target.barIndex];
                if (bar) {
                    bar.selected = false;
                    previous.series.updateBarColor(previous.target.barIndex);
                }
            } else {
                previous.series.setSelectedValue(-1, -1);
            }
        }
        this._selectedGlobalBarIndex = -1;
    }

    private findChartHit(objectPicker: ObjectPicker, viewportPosition: Gfx.Vector2): ChartHit | null {
        if (!this.scene || !this.camera || !this.options.chart)
            return null;

        const pickObjects = this._chartPickObjects;
        pickObjects.length = 0;
        for (const series of this.options.chart.series)
            series.addPickableMeshes(pickObjects);

        const intersections = objectPicker.pick(this.scene, this.camera, viewportPosition, Gfx.InstancedMesh, pickObjects) ?? [];

        for (const hit of intersections) {
            if (!(hit.object instanceof Gfx.InstancedMesh) || hit.instanceId === undefined)
                continue;

            const parent = hit.object.parent;
            if (!(parent instanceof Series))
                continue;

            const target = parent.resolvePickTarget(hit.object, hit.instanceId);
            if (target)
                return { series: parent, target };
        }

        return null;
    }

    private isSameTarget(first: ChartHit | null, second: ChartHit | null): boolean {
        if (!first || !second || first.series !== second.series || first.target.kind !== second.target.kind ||
            first.target.barIndex !== second.target.barIndex)
            return false;

        return first.target.kind === 'bar' ||
            (second.target.kind === 'point' && first.target.valueIndex === second.target.valueIndex);
    }

    /**
     * Handles the keydown event to track which keys are currently pressed.
     * @param e The keyboard event.
     */
    private handleKeyDown(e: KeyboardEvent): void {
        if (isUiBlockingInput())
            return;

        this.keysPressed[e.key.toLowerCase()] = true;

        if (!this.options.chart)
            return;

        if (e.shiftKey)
            this.isShiftPressed = true;

        if (e.altKey)
            this.isAltPressed = true;

        // Chart zoom and re-centering are canvas operations, so they only apply while the pointer
        // is over the canvas — the same rule the mouse-driven operations follow.
        if (!this.renderer.isPointerOver)
            return;

        if (e.key === '-' || e.key === '+' || e.key === '=') {
            // Changing chart zoom.
            const zoomFactor = e.key === '+' || e.key === '=' ? 2 : 0.5;

            this.options.chart.zoom = Chart.clampZoom(this.options.chart.zoom * zoomFactor);
        }
        else if (e.key === '0') {
            this.options.chart.zoom = 1;
        }
        else if (e.key === 'Home') {
            // Resetting camera position and rotation to default.
            this.centerCameraOnChart();
        }
    }

    /**
     * Handles the keyup event to track which keys are no longer pressed.
     * @param e The keyboard event.
     */
    private handleKeyUp(e: KeyboardEvent): void {
        this.keysPressed[e.key.toLowerCase()] = false;

        if (!e.shiftKey)
            this.isShiftPressed = false;

        if (!e.altKey)
            this.isAltPressed = false;
    }

    /**
     * Handles the blur event to reset the state of the camera movement.
     */
    private handleBlur(): void {
        this.keysPressed = {};
        this.isDragging = false;
        this.isAltPressed = false;
        this.isShiftPressed = false;
        this.isPanning = false;

        // The window lost focus, so no bar is hovered any more.
        this.resetHoverStates();
        this.options.chart?.setHoveredBarIndex(-1);
        this.clearHoveredButton();
        this.updateHoveredDragHandle(null);

        if (this.options.chart)
            this.options.chart.hoveredPane = null;
    }

    /**
     * Handles the mousedown event to initiate camera movement.
     * @param e The mouse event.
     */
    private handleMouseDown(e: MouseEvent): void {
        // The pane the drag starts in is the one that scrolls vertically, so it is resolved before
        // the drag begins.
        this._cacheVector2.set(e.clientX, e.clientY);
        const hoveredPane = this.updateHoveredPane(this.renderer.clientToViewport(this._cacheVector2));

        if (e.altKey && e.button === 0 || e.button === 2) {
            this.isDragging = true;
            this.lastMouseX = e.offsetX;
            this.lastMouseY = e.offsetY;
            e.preventDefault();
        }
        else
        if (e.button === 0 && hoveredPane) {
            // The left button scrolls the grid under the pointer. When no grid is hovered the left
            // button is left to the CameraMovement plugin, which rotates the camera instead.
            this.isScrolling = true;
            this.lastMouseX = e.offsetX;
            this.lastMouseY = e.offsetY;
            // The pane that scrolls vertically is fixed for the whole drag, so crossing a grid
            // boundary while dragging cannot switch the target.
            this._scrollPane = hoveredPane;
            e.preventDefault();
        }

        if (!this.options.chart)
            return;

        // Using ObjectPicker plugin to pick objects in the scene when the left mouse button is clicked without Alt key.
        if (!e.altKey && e.button === 0) {
            const objectPicker = this.rendererPass.getPlugin(ObjectPicker);

            this._cacheVector2.set(e.clientX, e.clientY);
            const viewportPosition = this.renderer.clientToViewport(this._cacheVector2);

            if (objectPicker) {
                // A 3D button wins over the chart geometry, so clicking one never selects a bar
                // behind it. The click is consumed, so the chart does not start scrolling either.
                const button = this.findButtonHit(objectPicker, viewportPosition);

                if (button) {
                    this.isScrolling = false;
                    button.onClick?.();
                    return;
                }

                // The title strip above a grid detaches it, so it can be moved freely.
                const dragPane = this.findPaneDragHandle(objectPicker, viewportPosition);

                if (dragPane) {
                    this.isScrolling = false;
                    this.startPaneDrag(dragPane, viewportPosition);
                    return;
                }

                const hit = this.findChartHit(objectPicker, viewportPosition);
                const wasSelected = this.isSameTarget(hit, this._selectedTarget);

                this.resetSelectionStates();


                if (hit && !wasSelected) {
                    this._selectedTarget = hit;
                    if (hit.target.kind === 'bar') {
                        hit.series.bars[hit.target.barIndex].selected = true;
                        this._selectedGlobalBarIndex = this.options.chart.scrollX + hit.target.barIndex;
                        hit.series.updateBarColor(hit.target.barIndex);
                    } else {
                        hit.series.setSelectedValue(hit.target.barIndex, hit.target.valueIndex);
                    }
                }
            }
        }
    }

    /**
     * Handles the mousemove event to update the camera's position and rotation based on mouse input.
     * @param e The mouse event.
     */
    private handleMouseMove(e: MouseEvent): void {
        const camera = this.camera;

        if (!camera)
            return;

        // Mouse movement is tracked on the window so a drag keeps working when the cursor briefly
        // leaves the canvas, but the chart must only react while the pointer is over the canvas.
        // Otherwise hovering the side panel would highlight bars and scroll the chart.
        if (!this.renderer.isPointerOver) {
            this.isScrolling = false;
            this._scrollPane = null;
            this.resetHoverStates();
            this.options?.chart?.setHoveredBarIndex(-1);
            this.clearHoveredButton();
            this.updateHoveredDragHandle(null);

            if (this.options?.chart)
                this.options.chart.hoveredPane = null;

            return;
        }

        this.lastMouseX = e.offsetX;
        this.lastMouseY = e.offsetY;

        const objectPicker = this.rendererPass.getPlugin(ObjectPicker);

        this._cacheVector2.set(e.clientX, e.clientY);
        const viewportPosition = this.renderer.clientToViewport(this._cacheVector2);

        // The pane under the cursor is resolved before anything else, so the hover highlight and
        // the camera-rotation decision always match the grid the pointer is actually over.
        this.updateHoveredPane(viewportPosition);

        // A pane being dragged by its title strip follows the cursor and previews its attach
        // position, instead of scrolling the chart.
        if (this._draggedPane) {
            this.updatePaneDrag(viewportPosition);
            return;
        }

        if (this.isScrolling) {
            const chart = this.options.chart;
            const pane = this._scrollPane;

            // The drag only scrolls while the pointer stays over the grid it started in. Moving the
            // pointer off that grid ends the scroll, so the chart does not keep moving while the
            // user is pointing somewhere else.
            if (!chart || !pane || !this.isPointerOverPane(pane, viewportPosition)) {
                this.isScrolling = false;
                this._scrollPane = null;
                return;
            }

            // Dragging scrolls the chart the same way the pointer moves: dragging left reveals the
            // bars to the right, dragging up reveals the prices above. The pixel delta is
            // converted into world units so the chart follows the cursor exactly, and the scroll
            // is applied without interpolation so the chart does not lag behind the pointer.
            //
            // Horizontal scrolling is chart-wide (every grid shares the same bars), while the
            // vertical scroll only moves the pane the drag started in.
            const worldPerPixel = this.getWorldPerPixel();

            chart.scrollTo(
                chart.targetScrollX - e.movementX * worldPerPixel.x,
                pane.targetScrollY - e.movementY * worldPerPixel.y,
                true,
                pane
            );

            this._restoreSelection();
        }
        else if (objectPicker) {
            const chart = this.options.chart;

            if (!chart)
                return;

            // Buttons are hovered before the chart geometry, so the pointer feedback matches what a
            // click would do.
            const button = this.findButtonHit(objectPicker, viewportPosition);

            this.updateHoveredButton(button, e);

            if (button) {
                chart.setHoveredBarIndex(-1);
                this.resetHoverStates();
                this.updateHoveredDragHandle(null);
                return;
            }

            // The title strip above a grid can be grabbed to move the grid, so it is outlined while
            // the pointer is over it.
            const dragPane = this.findPaneDragHandle(objectPicker, viewportPosition);

            this.updateHoveredDragHandle(dragPane);

            if (dragPane) {
                chart.setHoveredBarIndex(-1);
                this.resetHoverStates();
                return;
            }

            const hit = this.findChartHit(objectPicker, viewportPosition);

            // The hovered bar is resolved from the cursor's position over the chart rather than
            // from the picked geometry, so hovering anywhere in a bar column reports every
            // indicator's value at that bar — not just the series under the cursor. The picked
            // bar is only a fallback for cursors just outside the chart's bounds.
            const nearestBarIndex = this.findNearestBarIndex(viewportPosition);
            const hoveredBarIndex = nearestBarIndex >= 0 ? nearestBarIndex : (hit?.target.barIndex ?? -1);

            chart.setHoveredBarIndex(hoveredBarIndex);

            // Every visible series marks the hovered column, so all indicators are highlighted
            // from top to bottom instead of only the line nearest the cursor. Passing -1 as the
            // value channel marks the whole column. Hidden series are cleared so they do not
            // reappear with a stale marker once they are shown again.
            for (const series of chart.series)
                series.setHoveredValue(series.visible ? hoveredBarIndex : -1, -1);
        }
    }

    /**
     * Handles the mouseup event to stop camera movement.
     * @param e The mouse event.
     */
    private handleMouseUp(e: MouseEvent): void {
        this.isPanning = false;
        this.isDragging = false;
        this.isAltPressed = false;
        this.isScrolling = false;
        this._scrollPane = null;

        // Releasing the mouse finishes a pane drag, attaching the pane when it was dropped near
        // the stack.
        if (this._draggedPane)
            this.endPaneDrag();
    }

    /**
     * Clears the hover state when the cursor leaves the canvas, so the tooltip and the bar
     * highlight do not linger over a chart the mouse is no longer over.
     */
    private handleMouseLeave(): void {
        this.resetHoverStates();
        this.options.chart?.setHoveredBarIndex(-1);
        this.clearHoveredButton();
        this.updateHoveredDragHandle(null);

        if (this.options.chart)
            this.options.chart.hoveredPane = null;
    }

    /**
     * Handles the mouse wheel event to zoom the chart in or out around the cursor.
     *
     * Scrolling the wheel up zooms in and scrolling it down zooms out. The bar under the cursor
     * stays under the cursor, so the chart grows towards the pointer instead of its centre.
     *
     * @param e The wheel event.
     */
    private handleWheel(e: WheelEvent): void {
        e.preventDefault();

        const chart = this.options.chart;

        if (!chart || e.deltaY === 0)
            return;

        // Fractional notches (trackpads) are handled by scaling the factor exponentially, so a
        // small delta produces a proportionally small zoom change.
        const notches = -e.deltaY / 100;
        const factor = Math.pow(Chart.ZOOM_WHEEL_FACTOR, notches);

        // The anchor is the cursor's horizontal position inside the chart, so the bar under the
        // pointer stays put while zooming.
        this._cacheVector2.set(e.clientX, e.clientY);
        const viewportPosition = this.renderer.clientToViewport(this._cacheVector2);
        const localX = this.getChartLocalX(viewportPosition);
        const bbox = chart.getBBox();
        const anchor = localX === null || bbox.max.x <= bbox.min.x
            ? 0.5
            : (localX - bbox.min.x) / (bbox.max.x - bbox.min.x);

        chart.zoomBy(factor, anchor);
    }
}
