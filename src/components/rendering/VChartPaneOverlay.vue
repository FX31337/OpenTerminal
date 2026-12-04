<!-- TEMPLATE -->

<template>

    <div
        class="chart-pane-drop-layer"
        :class="{ 'is-drag-active': dragging }"
        @dragover.prevent="onDragOver"
        @dragleave="onDragLeave"
        @drop.prevent="onDrop"
    ></div>

</template>


<!-- SCRIPT -->

<script lang="ts">

    import * as Gfx from 'three';
    import { Chart, type ChartIndicatorDropTarget } from '../../api/rendering/objects/Chart';
    import { type ChartPane } from '../../api/rendering/objects/ChartPane';
    import { type VCanvas3D } from './VCanvas3D.vue';

    /**
     * Drop target for indicators dragged out of the configuration panel.
     *
     * The grids, their close buttons, the "Add grid" button and the drop highlight are all real 3D
     * objects drawn by the scene, so they rotate and move together with the camera. This component
     * only provides the HTML5 drag-and-drop plumbing, which the browser cannot deliver to a WebGL
     * canvas: it resolves which grid the pointer is over and asks the chart to highlight it in 3D.
     *
     * Dropping onto a grid moves the indicator into it. Dropping into the band around a grid
     * boundary — above the first grid, between two grids, or below the last one — creates a new
     * grid there and moves the indicator into it. The boundary is previewed with the same green
     * line the chart uses when a grid is dragged to a new position in the stack.
     */
    @Component({
        emits: ['drop-indicator', 'insert-indicator'],
        expose: [],
    })
    export class VChartPaneOverlay extends Vue {

        /** The charts currently mounted in the scene. */
        @Prop({ type: Array, default: () => [] })
        charts!: Chart[];

        /** The canvas component, used to reach the renderer and its camera. */
        @Prop({ type: Object, default: null })
        canvas!: VCanvas3D | null;

        /**
         * Whether an indicator is currently being dragged.
         *
         * The layer only captures pointer events while a drag is in progress, so the chart
         * underneath stays fully interactive the rest of the time.
         */
        @Prop({ type: Boolean, default: false })
        dragging!: boolean;

        /** Chart whose pane is currently highlighted, or `null`. */
        private highlightedChart: Chart | null = null;

        /** Pane currently highlighted as a drop target, or `null`. */
        private highlightedPane: ChartPane | null = null;

        /** Chart whose drop line is currently shown, or `null`. */
        private dropLineChart: Chart | null = null;

        /** Stack index the drop line currently previews, or `null` when no line is shown. */
        private dropLineIndex: number | null = null;

        /** Scratch vector reused for the chart-local cursor position. */
        private _local: Gfx.Vector3 = new Gfx.Vector3();

        /** Scratch vector reused for the ray/plane intersection. */
        private _intersection: Gfx.Vector3 = new Gfx.Vector3();

        /** Plane of the chart the cursor ray is intersected with. */
        private _plane: Gfx.Plane = new Gfx.Plane(new Gfx.Vector3(0, 0, 1), 0);

        /** Scratch normal used when rebuilding `_plane`. */
        private _planeNormal: Gfx.Vector3 = new Gfx.Vector3();

        /** Scratch point used when rebuilding `_plane`. */
        private _planePoint: Gfx.Vector3 = new Gfx.Vector3();

        /** Raycaster used to resolve the cursor position over the chart. */
        private _raycaster: Gfx.Raycaster = new Gfx.Raycaster();

        /** Scratch vector reused for the normalized device coordinates. */
        private _ndc: Gfx.Vector2 = new Gfx.Vector2();

        public unmounted(): void {
            this.clearHighlight();
            this.clearDropLine();
        }

        /**
         * Clears the preview when the drag ends anywhere, including outside of the canvas.
         *
         * `dragleave` is not reliable when the drop happens on another element, so the end of the
         * drag is what guarantees the highlight and the drop line never stay behind.
         */
        @Watch('dragging')
        public onDraggingChanged(dragging: boolean): void {
            if (dragging)
                return;

            this.clearHighlight();
            this.clearDropLine();
        }

        /**
         * Resolves the drop target under the cursor and previews it in 3D.
         *
         * A grid under the cursor is highlighted, a boundary between two grids shows the green
         * drop line — the same line the chart draws while a grid is dragged to a new position.
         */
        public onDragOver(event: DragEvent): void {
            if (event.dataTransfer)
                event.dataTransfer.dropEffect = 'move';

            const hit = this.resolveDropTargetAt(event);

            if (!hit) {
                this.clearHighlight();
                this.clearDropLine();
                return;
            }

            if (hit.target.kind === 'insert') {
                this.clearHighlight();
                this.showDropLine(hit.chart, hit.target.index);
                return;
            }

            this.clearDropLine();

            if (this.highlightedChart === hit.chart && this.highlightedPane === hit.target.pane)
                return;

            this.clearHighlight();

            this.highlightedChart = hit.chart;
            this.highlightedPane = hit.target.pane;

            hit.chart.setHighlightedPane(hit.target.pane.uuid);
        }

        /** Clears the highlight when the pointer leaves the canvas. */
        public onDragLeave(): void {
            this.clearHighlight();
            this.clearDropLine();
        }

        /**
         * Moves the dragged indicator into the grid it was dropped on, or into a new grid created
         * at the boundary it was dropped on.
         */
        public onDrop(event: DragEvent): void {
            event.stopPropagation();

            const hit = this.resolveDropTargetAt(event);

            this.clearHighlight();
            this.clearDropLine();

            if (!hit)
                return;

            if (hit.target.kind === 'insert') {
                this.$emit('insert-indicator', {
                    chartId: hit.chart.uuid,
                    index: hit.target.index,
                });

                return;
            }

            this.$emit('drop-indicator', {
                chartId: hit.chart.uuid,
                paneId: hit.target.pane.uuid,
            });
        }

        /** Removes the 3D highlight from the chart that currently shows one. */
        private clearHighlight(): void {
            this.highlightedChart?.setHighlightedPane(null);

            this.highlightedChart = null;
            this.highlightedPane = null;
        }

        /**
         * Shows the green drop line at the given stack position, or keeps the current one when it
         * already previews that position.
         */
        private showDropLine(chart: Chart, index: number): void {
            if (this.dropLineChart === chart && this.dropLineIndex === index)
                return;

            this.clearDropLine();

            this.dropLineChart = chart;
            this.dropLineIndex = index;

            chart.setDropLine(chart.getAttachLineY(index));
        }

        /** Hides the drop line of the chart that currently shows one. */
        private clearDropLine(): void {
            this.dropLineChart?.setDropLine(null);

            this.dropLineChart = null;
            this.dropLineIndex = null;
        }

        /**
         * Resolves which chart and where in it the cursor is over.
         *
         * The cursor ray is intersected with each chart's plane and the resulting chart-local
         * position is mapped onto the panes and the boundaries between them, so the preview
         * matches what the indicator would actually do when dropped.
         */
        private resolveDropTargetAt(event: DragEvent): { chart: Chart; target: ChartIndicatorDropTarget } | null {
            const renderer = this.canvas?.renderer;
            const camera = renderer?.getRenderPass('main')?.camera;
            const container = renderer?.container;

            if (!renderer || !camera || !container)
                return null;

            const rect = container.getBoundingClientRect();

            this._ndc.set(
                ((event.clientX - rect.left) / rect.width) * 2 - 1,
                -((event.clientY - rect.top) / rect.height) * 2 + 1
            );

            this._raycaster.setFromCamera(this._ndc, camera.native);

            for (const chart of this.charts) {
                this._planeNormal.set(0, 0, 1).transformDirection(chart.matrixWorld);
                this._planePoint.set(0, 0, 0).applyMatrix4(chart.matrixWorld);
                this._plane.setFromNormalAndCoplanarPoint(this._planeNormal, this._planePoint);

                if (!this._raycaster.ray.intersectPlane(this._plane, this._intersection))
                    continue;

                this._local.copy(this._intersection);
                chart.worldToLocal(this._local);

                const bbox = chart.getBBox();

                // The insert zones above the top grid and below the bottom one reach outside of
                // the chart's box, so the box is grown before it is tested.
                const margin = chart.indicatorInsertEdge;

                if (this._local.x < bbox.min.x || this._local.x > bbox.max.x ||
                    this._local.y < bbox.min.y - margin || this._local.y > bbox.max.y + margin)
                    continue;

                const target = chart.getIndicatorDropTargetAt(this._local.x, this._local.y);

                if (target)
                    return { chart, target };
            }

            return null;
        }
    }

    export default toNative(VChartPaneOverlay);

</script>


<!-- STYLE -->

<style lang="scss" scoped>

    .chart-pane-drop-layer {
        position: absolute;
        inset: 0;
        // The layer only captures the pointer while an indicator is dragged, so the chart
        // underneath stays fully interactive the rest of the time.
        pointer-events: none;

        &.is-drag-active {
            pointer-events: auto;
        }
    }

</style>
