import { lazy, Suspense } from "react";
import type { EChartsWrapperProps } from "./EChartsWrapper";

const Chart = lazy(() => import("./EChartsWrapper").then(module => ({ default: module.EChartsWrapper })));

export function LazyDashboardChart(props: EChartsWrapperProps) {
  return <Suspense fallback={
    <div className="placeholder-glow" style={{ height: props.height ?? 360 }} role="status" aria-label="Carregando gráfico">
      <span className="placeholder col-5 rounded" aria-hidden="true" />
    </div>
  }>
    <Chart {...props} />
  </Suspense>;
}
