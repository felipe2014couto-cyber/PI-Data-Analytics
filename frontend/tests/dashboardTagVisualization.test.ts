import { expect, it } from "vitest";
import { buildCombinedLineOption } from "../src/components/DashboardTagVisualization";
import type { TimeSeriesSeries } from "../src/types";

it("plots tags of different units in the same chart with independent axes", () => {
  const speed: TimeSeriesSeries = {
    tag_id: 20, tag_name: "RB1.VEL", display_name: "Velocidade", equipment: "RB1",
    section: null, variable_type: null, unit: "m/min",
    points: [{ timestamp: "2026-11-25T14:00:00Z", value: 20, good: true, questionable: false, substituted: false }],
  };
  const current = { ...speed, tag_id: 11, tag_name: "RB1.RET3", display_name: "Retificador 03", unit: "A" };

  expect(buildCombinedLineOption([speed, current])).toMatchObject({
    yAxis: [{ name: "m/min", position: "left" }, { name: "A", position: "right" }],
    series: [{ name: "Velocidade", yAxisIndex: 0 }, { name: "Retificador 03", yAxisIndex: 1 }],
  });
});
