import type { CepVariableResult } from "../types";

const number = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 3 });
const date = new Intl.DateTimeFormat("pt-BR", {
  dateStyle: "short", timeStyle: "medium", timeZone: "America/Sao_Paulo",
});

export function CepSpecificationMetrics({ metrics }: { metrics: CepVariableResult["specification_metrics"] }) {
  if (!metrics) return <>—</>;
  const segments = metrics.capability_segments;
  return <div className="small">
    <div>Erro médio: {metrics.mean_error == null ? "—" : number.format(metrics.mean_error)}</div>
    {segments.length === 0 ? <div>Cp / Cpk: —</div> : segments.length === 1
      ? <div>Cp {number.format(segments[0].cp)} · Cpk {number.format(segments[0].cpk)}</div>
      : <details>
        <summary>Cp / Cpk por trecho ({segments.length})</summary>
        <ul className="ps-3 mb-0">
          {segments.map(segment => <li key={segment.start}>
            {date.format(new Date(segment.start))} a {date.format(new Date(segment.end))} ·
            faixa {number.format(segment.lower)} a {number.format(segment.upper)} ·
            {number.format(segment.samples)} leituras · Cp {number.format(segment.cp)} · Cpk {number.format(segment.cpk)}
          </li>)}
        </ul>
      </details>}
  </div>;
}
