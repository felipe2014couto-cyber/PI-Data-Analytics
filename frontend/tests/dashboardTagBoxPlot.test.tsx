import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { EChartsOption } from "echarts";

const mockBoxplotApi = vi.fn();

vi.mock("../src/api", () => ({
  equipmentsApi: { list: vi.fn().mockResolvedValue({ items: [], pages: 1 }) },
  sectionsApi: { list: vi.fn().mockResolvedValue({ items: [], pages: 1 }) },
  piTagsApi: { list: vi.fn().mockResolvedValue({ items: [], pages: 1 }) },
  timeSeriesApi: {
    query: vi.fn(),
    boxplot: (...args: unknown[]) => mockBoxplotApi(...args),
  },
}));

vi.mock("../src/components/LazyDashboardChart", () => ({
  LazyDashboardChart: ({ option }: { option: EChartsOption }) => (
    <div data-testid="mock-dashboard-chart">{JSON.stringify(option)}</div>
  ),
}));

import {
  DashboardTagFields,
  DashboardTagVisualization,
  type TagVisualization,
} from "../src/components/DashboardTagVisualization";

describe("DashboardTagVisualization boxplot grouping", () => {
  it("exposes Agrupamento and Mostrar outliers in DashboardTagFields when kind is boxplot", () => {
    const onChange = vi.fn();
    const value: TagVisualization = {
      kind: "boxplot",
      equipmentId: 1,
      sectionId: 0,
      tagId: 10,
      secondaryTagId: 0,
      boxPlotGroupBy: "none",
      boxPlotShowOutliers: true,
    };

    render(<DashboardTagFields value={value} onChange={onChange} />);

    const select = screen.getByLabelText("Agrupamento") as HTMLSelectElement;
    expect(select.value).toBe("none");
    fireEvent.change(select, { target: { value: "month" } });
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ boxPlotGroupBy: "month" }));

    const outliersSwitch = screen.getByLabelText("Mostrar outliers") as HTMLInputElement;
    expect(outliersSwitch.checked).toBe(true);
    fireEvent.click(outliersSwitch);
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ boxPlotShowOutliers: false }));
  });

  it("queries /time-series/boxplot with group_by=month and renders monthly categories", async () => {
    mockBoxplotApi.mockResolvedValue({
      start_time: "2026-01-01T00:00:00Z",
      end_time: "2026-12-01T00:00:00Z",
      group_by: "month",
      timezone: "America/Sao_Paulo",
      series: [
        {
          tag_id: 2,
          tag_name: "RB3.VEL",
          display_name: "Velocidade",
          unit: "m/min",
          buckets: [
            {
              key: "2026-11",
              label: "Nov/2026",
              bucket_start: "2026-11-01T03:00:00Z",
              bucket_end: "2026-12-01T03:00:00Z",
              count: 1000,
              min: 10,
              lower_whisker: 12,
              q1: 20,
              median: 25,
              q3: 30,
              upper_whisker: 38,
              max: 42,
              mean: 25.4,
              stddev: 5.1,
              iqr: 10,
              lower_fence: 5,
              upper_fence: 45,
              outlier_count: 0,
              outlier_percentage: 0,
              outliers: [],
              outliers_truncated: false,
            },
          ],
        },
      ],
      query_execution: {
        source: "cagg_daily",
        duration_ms: 45,
        used_approximate_percentiles: true,
        total_samples: 1000,
      },
    });

    render(
      <DashboardTagVisualization
        config={{
          kind: "boxplot",
          equipmentId: 1,
          sectionId: 0,
          tagId: 2,
          secondaryTagId: 0,
          boxPlotGroupBy: "month",
          boxPlotShowOutliers: true,
        }}
        start="2026-01-01T00:00:00Z"
        end="2026-12-01T00:00:00Z"
        relativePeriod={false}
        height={240}
      />,
    );

    await waitFor(() => {
      expect(mockBoxplotApi).toHaveBeenCalledWith(
        expect.objectContaining({
          tag_ids: [2],
          group_by: "month",
        }),
        expect.any(AbortSignal),
      );
    });

    const chart = await screen.findByTestId("mock-dashboard-chart");
    expect(chart.textContent).toContain("Nov/2026");
  });
});
