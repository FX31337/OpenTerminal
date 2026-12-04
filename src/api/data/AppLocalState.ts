import { shallowReactive } from "vue";
import { type Chart } from "../rendering/objects/Chart";
import { type ChartPane } from "../rendering/objects/ChartPane";
import { type AppRoamingState } from "./AppRoamingState";
import { VApp } from "@/VApp.vue";
import { Runner } from "../tester/Runner";

export type AppLocalStateChart = {
    threejs: {
        chart: Chart;
        /** The vertically stacked panes (grids) of the chart, topmost first. */
        panes: ChartPane[];
    };
    runner: Runner;
};

export type AppLocalStateType = {
    charts: Record<string, AppLocalStateChart>;
    mounted(chart: Chart, chartConfig: any): void;
    unmounted(chartId: string): void;

};

// Storing local state for the application, e.g. Three.js Chart and ChartGrid objects.
export const AppLocalState = {

    /**
     * Reactive storage for all charts in the application.
     * 
     * Keyed by chart UUID.
     */
    charts: shallowReactive<AppLocalStateType["charts"]>({}),

    init(app: VApp, roamingState: typeof AppRoamingState) {
        // Mounting existing charts from the roaming state into the local state.
        for (const chartConfig of Object.values(roamingState.charts)) {
            app.addChart(chartConfig);
        }
    },

    /**
     * Mount a new chart and its panes into the local state.
     * 
     * @param chart The Three.js chart object to mount.
     * @param chartConfig The roaming state configuration of the chart.
     */
    mounted(chart: Chart, chartConfig: any) {
        this.charts[chart.uuid] = {
            threejs: {
                chart,
                panes: chart.panes
            },
            runner: new Runner(chart, chartConfig)
        };
    },

    unmounted(chartId: string) {
        delete this.charts[chartId];
    },

} as AppLocalStateType;
