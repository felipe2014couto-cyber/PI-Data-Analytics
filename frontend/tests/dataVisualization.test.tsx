import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, waitFor, fireEvent, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";

import {
  apiMock,
  connectedHealthFixture,
  mockApiModule,
  notConfiguredHealthFixture,
  paginated,
  equipmentFixture,
  piTagFixture,
  sectionFixture,
  variableTypeFixture,
} from "./mocks/api";
import { unitResponse } from "./fixtures/productionUnits";
import * as csvUtils from "../src/utils/csv";
import type { PiTag, TimeSeries, VisualConfigurationDocument } from "../src/types";

vi.mock("../src/api", () => mockApiModule());
vi.mock("../src/components/EChartsWrapper");

import App from "../src/App";

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/*" element={<App />} />
      </Routes>
    </MemoryRouter>,
  );
}

function setSelectValue(element: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLSelectElement.prototype,
    "value",
  )?.set;
  setter?.call(element, value);
  element.dispatchEvent(new Event("change", { bubbles: true }));
}

async function submitFirstAvailableTag() {
  const equipmentSelect = (await screen.findByTestId("equipment-select")) as HTMLSelectElement;
  await waitFor(() => expect(equipmentSelect.options.length).toBeGreaterThan(1));
  fireEvent.change(equipmentSelect, { target: { value: "1" } });
  await waitFor(() => expect(screen.getByTestId("section-select")).not.toBeDisabled());
  const tagList = await screen.findByTestId("tag-multi-select");
  const option = await within(tagList).findByTestId("tag-option-1");
  fireEvent.click(option);
  await waitFor(() => expect(option).toHaveAttribute("data-selected", "true"));
  fireEvent.click(await screen.findByTestId("filters-submit"));
}

const TIME_SERIES: TimeSeries = {
  start_time: "2026-07-15T00:00:00Z",
  end_time: "2026-07-15T01:00:00Z",
  mode: "recorded",
  series: [
    {
      tag_id: 1,
      tag_name: "RB3.TEMP",
      display_name: "Temperatura",
      equipment: "RB3",
      section: "ENTRADA",
      variable_type: "TEMPERATURE",
      unit: "C",
      points: [
        { timestamp: "2026-07-15T00:00:00Z", value: 1.5, good: true, questionable: false, substituted: false },
        { timestamp: "2026-07-15T00:01:00Z", value: 2.5, good: true, questionable: false, substituted: false },
      ],
    },
  ],
  errors: [],
};

const TEXTUAL_SERIES = {
  ...TIME_SERIES.series[0],
  tag_id: 2,
  tag_name: "RB3.STATE",
  display_name: "Estado",
  unit: null,
  points: [
    { timestamp: "2026-07-15T00:00:00Z", value: "600", good: true, questionable: false, substituted: false },
    { timestamp: "2026-07-15T00:01:00Z", value: "RUN", good: true, questionable: false, substituted: false },
  ],
};

describe("Data visualization page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMock.visualConfigHistory.mockResolvedValue([]);
    apiMock.timeSeriesBoxPlot.mockResolvedValue({
      series: [],
      query_execution: { source: "raw_sql", duration_ms: 10, total_samples: 0, used_approximate_percentiles: true },
    });
    apiMock.listEquipments.mockResolvedValue(paginated([equipmentFixture]));
    apiMock.listSections.mockResolvedValue(paginated([sectionFixture]));
    apiMock.listVariableTypes.mockResolvedValue(paginated([variableTypeFixture]));
  });

  it("loads equipment, section and variable type lookups", async () => {
    apiMock.listPiTags.mockResolvedValue(paginated([piTagFixture]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    renderAt("/analises/visualizacao");
    await waitFor(() => {
      expect(apiMock.listEquipments).toHaveBeenCalled();
    });
    expect(apiMock.listSections).toHaveBeenCalled();
    expect(apiMock.listVariableTypes).toHaveBeenCalled();
    expect(apiMock.listPiTags).toHaveBeenCalled();
    expect(screen.getByTestId("data-filters-panel")).toBeInTheDocument();
  });

  it("allows selecting a non-numeric PI tag and sends it in the temporal query", async () => {
    const stringTag: PiTag = {
      ...piTagFixture,
      id: 55,
      pi_tag_name: "RB3.STATUS_TEXT",
      display_name: "Estado textual",
      data_type: "NON_NUMERIC",
    };
    apiMock.listPiTags.mockResolvedValue(paginated([stringTag]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockResolvedValue({
      ...TIME_SERIES,
      series: [{ ...TEXTUAL_SERIES, tag_id: 55, tag_name: stringTag.pi_tag_name, display_name: stringTag.display_name, data_type: "STRING" }],
    });
    renderAt("/analises/visualizacao");
    const user = userEvent.setup();
    const equipmentSelect = (await screen.findByTestId("equipment-select")) as HTMLSelectElement;
    await waitFor(() => expect(equipmentSelect.options.length).toBeGreaterThan(1));
    await user.selectOptions(equipmentSelect, "1");
    await waitFor(() => expect(equipmentSelect).toHaveValue("1"));
    const tagList = await screen.findByTestId("tag-multi-select");
    const option = await within(tagList).findByTestId("tag-option-55");
    expect(within(option).getByText("STRING")).toBeInTheDocument();
    await user.click(option);
    await waitFor(() => expect(option).toHaveAttribute("data-selected", "true"));
    const submit = screen.getByTestId("filters-submit");
    expect(submit).toBeEnabled();
    await user.click(submit);
    await waitFor(() => expect(apiMock.timeSeriesQuery).toHaveBeenCalledWith(
      expect.objectContaining({ tag_ids: [55] }), expect.anything(),
    ), { timeout: 15_000 });
  });

  it("restaura configuração completa sem efeitos dependentes apagarem as tags", async () => {
    const document: VisualConfigurationDocument = {
      schema_version: 1,
      visual_rules: { enabled: false, selectedSeriesInstanceId: null, bySeries: {} },
      sidebar_state: {
        filters: {
          analysisModel: "unit", equipmentId: 1, sectionId: 1, variableTypeId: 1,
          timePeriod: { kind: "preset", preset: "PT1H" }, timezone: "America/Sao_Paulo",
          mode: "recorded", interval: "5m", maxCount: 2000, resolutionMode: "manual",
          targetPointsPerTag: 5000, ignoreBadQuality: false, visualization: "line", timeAnalysisRule: "MEDIA",
          filterConfiguration: { quality: { excludeBad: false, excludeQuestionable: true, excludeSubstituted: false }, rules: [] },
        },
        selectedTagIds: [1],
        seriesAssignments: [{ tagId: 1, order: 0, lineAxis: "secondary", scatterRole: "none" }],
        metricConfiguration: { kind: "single", metric: "mean" },
        comparison: { type: "disabled", contextBEquipmentId: null, contextBCategoryId: null, contextBTagIds: [], contextBStart: "", contextBEnd: "" },
      },
    };
    const savedConfig = { id: "complete", name: "Completa", description: null, current_version: 4, created_at: "2026-01-01", updated_at: "2026-01-01", document };
    apiMock.listSections.mockResolvedValue(paginated([{ ...sectionFixture, um_tag_id: 2 }]));
    apiMock.listVariableTypes.mockResolvedValue(paginated([
      variableTypeFixture,
      { ...variableTypeFixture, id: 2, code: "UM", name: "UM", filter_data_type: "STRING" },
    ]));
    apiMock.listPiTags.mockResolvedValue(paginated([
      piTagFixture,
      { ...piTagFixture, id: 2, variable_type_id: 2, pi_tag_name: "RB3.UM", data_type: "NON_NUMERIC" },
    ]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.productionUnitsAnalyze.mockResolvedValue(unitResponse());
    apiMock.visualConfigList.mockResolvedValue([savedConfig]); apiMock.visualConfigGet.mockResolvedValue(savedConfig);
    renderAt("/analises/visualizacao");
    await waitFor(() => expect(screen.getByTestId("visual-config-select")).toHaveValue(""));
    fireEvent.change(screen.getByTestId("visual-config-select"), { target: { value: "complete" } });
    fireEvent.click(screen.getByRole("button", { name: "Ações da configuração" })); fireEvent.click(screen.getByText("Abrir"));
    await waitFor(() => expect(screen.getByTestId("equipment-select")).toHaveValue("1"), { timeout: 3000 });
    expect(screen.getByTestId("section-select")).toHaveValue("1");
    expect(screen.getByTestId("variable-type-select")).toHaveValue("1");
    expect(screen.getByTestId("period-kind")).toHaveValue("preset");
    expect(screen.getByTestId("period-preset")).toHaveValue("PT1H");
    expect(within(screen.getByTestId("tag-multi-select")).getByTestId("tag-option-1")).toHaveAttribute("data-selected", "true");
    expect(screen.getByText("Aberta: Completa, versão 4")).toBeInTheDocument();
    expect(screen.getByTestId("visual-config-current-status")).toHaveTextContent("Configuração salva");
    expect(apiMock.timeSeriesQuery).not.toHaveBeenCalled();
    expect(screen.queryByRole("checkbox", { name: "Ignorar qualidade ruim" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("filters-submit"));
    await waitFor(() => expect(apiMock.productionUnitsAnalyze).toHaveBeenCalledWith(
      expect.objectContaining({
        filter_configuration: expect.objectContaining({
          quality: { excludeBad: true, excludeQuestionable: true, excludeSubstituted: false },
        }),
      }),
      expect.anything(),
    ));
  });

  it("salva e reabre o agrupamento, os outliers e os limites vinculados", async () => {
    apiMock.listPiTags.mockResolvedValue(paginated([{ ...piTagFixture, lower_limit_tag: "RB3.TEMP.LOW" }]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.visualConfigList.mockResolvedValue([]);
    apiMock.visualConfigCreate.mockImplementation(async (name: string, document: VisualConfigurationDocument) => {
      const saved = { id: "monthly-boxplot", name, description: null, current_version: 1, created_at: "", updated_at: "", document };
      apiMock.visualConfigList.mockResolvedValue([saved]);
      apiMock.visualConfigGet.mockResolvedValue(saved);
      return saved;
    });
    const chooseAction = (action: string) => {
      fireEvent.click(screen.getByRole("button", { name: "Ações da configuração" }));
      fireEvent.click(screen.getByText(action));
    };
    renderAt("/analises/visualizacao");
    fireEvent.change(await screen.findByTestId("visualization-select"), { target: { value: "boxplotSimplified" } });
    await submitFirstAvailableTag();

    const grouping = await screen.findByRole("combobox", { name: "Agrupamento:" });
    const outliers = screen.getByRole("checkbox", { name: "Mostrar outliers" });
    fireEvent.change(grouping, { target: { value: "month" } });
    fireEvent.click(outliers);
    fireEvent.click(screen.getByTestId("open-cyclic-filters-modal-btn"));
    fireEvent.click(await screen.findByTestId("cyclic-limits-switch"));
    fireEvent.click(screen.getByTestId("cyclic-limit-checkbox-tag:1"));
    fireEvent.click(screen.getByTestId("close-cyclic-filters-modal-btn"));
    await waitFor(() => expect(screen.queryByTestId("cyclic-filters-modal")).not.toBeInTheDocument());
    chooseAction("Salvar nova");
    const saveDialog = screen.getByRole("dialog");
    fireEvent.change(within(saveDialog).getByTestId("visual-config-name"), { target: { value: "Boxplot mensal" } });
    fireEvent.click(within(saveDialog).getByRole("button", { name: "Salvar nova" }));
    await waitFor(() => expect(apiMock.visualConfigCreate).toHaveBeenCalledWith("Boxplot mensal", expect.objectContaining({
      sidebar_state: expect.objectContaining({
        boxPlot: { groupBy: "month", showOutliers: false },
        cyclicLimits: { enabled: true, selectedSeriesInstanceIds: ["tag:1"] },
        filters: expect.objectContaining({ visualization: "boxplotSimplified" }),
      }),
    })));
    await screen.findByRole("option", { name: "Boxplot mensal (v1)" });
    const status = screen.getByTestId("visual-config-current-status");
    expect(status).toHaveTextContent("Configuração salva");
    fireEvent.change(grouping, { target: { value: "week" } });
    fireEvent.click(outliers);
    expect(status).toHaveTextContent("Rascunho com alterações");

    chooseAction("Abrir");
    await waitFor(() => expect(status).toHaveTextContent("Configuração salva"));
    fireEvent.click(screen.getByTestId("filters-submit"));
    expect(await screen.findByRole("combobox", { name: "Agrupamento:" })).toHaveValue("month");
    expect(screen.getByRole("checkbox", { name: "Mostrar outliers" })).not.toBeChecked();
    expect(status).toHaveTextContent("Configuração salva");
    fireEvent.click(screen.getByTestId("open-cyclic-filters-modal-btn"));
    expect(await screen.findByTestId("cyclic-limits-switch")).toBeChecked();
    expect(screen.getByTestId("cyclic-limit-checkbox-tag:1")).toBeChecked();
  });

  it("keeps period and context values mounted when their sections are collapsed", async () => {
    apiMock.listPiTags.mockResolvedValue(paginated([piTagFixture]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    renderAt("/analises/visualizacao");

    const equipmentSelect = (await screen.findByTestId("equipment-select")) as HTMLSelectElement;
    await waitFor(() => expect(equipmentSelect.options.length).toBeGreaterThan(1));
    fireEvent.change(equipmentSelect, { target: { value: "1" } });
    await waitFor(() => expect(equipmentSelect).toHaveValue("1"));
    fireEvent.click(screen.getByRole("button", { name: "Período" }));
    fireEvent.click(screen.getByRole("button", { name: "Contexto" }));

    expect(screen.getByTestId("period-kind")).toBeInTheDocument();
    expect(screen.getByTestId("equipment-select")).toHaveValue("1");
    expect(screen.getByTestId("variable-type-select")).toBeVisible();
    expect(screen.getByTestId("tag-multi-select")).toBeVisible();
  });

  it("offers SIP sources and sends their IDs to the chart endpoint", async () => {
    apiMock.listPiTags.mockResolvedValue(paginated([]));
    apiMock.listSipSources.mockResolvedValue([{
      id: 7, equipment_id: 1, section_id: null, variable_type_id: 1,
      name: "Temperatura SIP", sql_text: "SELECT TS, PV FROM MEDICOES",
      timestamp_column: "TS", value_column: "PV", active: true,
      created_at: "2026-01-01T00:00:00", updated_at: "2026-01-01T00:00:00",
    }]);
    apiMock.piHealth.mockResolvedValue(notConfiguredHealthFixture);
    apiMock.timeSeriesQuery.mockResolvedValue({
      ...TIME_SERIES,
      series: [{ ...TIME_SERIES.series[0], tag_id: -7, display_name: "Temperatura SIP" }],
      query_execution: { source: "sip" },
    });
    renderAt("/analises/visualizacao");
    const equipmentSelect = (await screen.findByTestId("equipment-select")) as HTMLSelectElement;
    fireEvent.change(equipmentSelect, { target: { value: "1" } });
    const sipOption = await within(await screen.findByTestId("tag-multi-select")).findByTestId("tag-option--7");
    fireEvent.click(sipOption);
    await waitFor(() => expect(sipOption).toHaveAttribute("data-selected", "true"));
    fireEvent.click(screen.getByTestId("filters-submit-top"));
    await waitFor(() => expect(apiMock.timeSeriesQuery).toHaveBeenCalledWith(
      expect.objectContaining({ tag_ids: [-7], mode: "recorded" }), expect.anything(),
    ));
  });

  it("runs the existing query action from the top CSV toolbar", async () => {
    apiMock.listPiTags.mockResolvedValue(paginated([piTagFixture]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockResolvedValue(TIME_SERIES);
    renderAt("/analises/visualizacao");

    const equipmentSelect = (await screen.findByTestId("equipment-select")) as HTMLSelectElement;
    fireEvent.change(equipmentSelect, { target: { value: "1" } });
    const tagList = await screen.findByTestId("tag-multi-select");
    fireEvent.click(await within(tagList).findByTestId("tag-option-1"));
    fireEvent.click(screen.getByTestId("filters-submit-top"));

    await waitFor(() => expect(apiMock.timeSeriesQuery).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("filters-submit")).toBeInTheDocument();
  });

  it("starts graph configuration collapsed and preserves its values independently from filters", async () => {
    apiMock.listPiTags.mockResolvedValue(paginated([piTagFixture]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    renderAt("/analises/visualizacao");

    const graphToggle = await screen.findByTestId("graph-configuration-toggle");
    const filtersToggle = screen.getByTestId("advanced-filters-toggle");
    expect(graphToggle).toHaveAttribute("aria-expanded", "false");
    expect(filtersToggle).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(graphToggle);
    const visualization = screen.getByTestId("visualization-select") as HTMLSelectElement;
    fireEvent.change(visualization, { target: { value: "line" } });
    fireEvent.click(graphToggle);
    fireEvent.click(graphToggle);

    expect(visualization).toHaveValue("line");
    expect(filtersToggle).toHaveAttribute("aria-expanded", "false");
  });

  it("uses the recorded aggregate path without exposing legacy source modes", async () => {
    apiMock.listPiTags.mockResolvedValue(paginated([piTagFixture]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    renderAt("/analises/visualizacao");

    await screen.findByTestId("data-filters-panel");
    expect(screen.queryByTestId("mode-interpolated")).toBeNull();
    expect(screen.queryByTestId("mode-recorded")).toBeNull();
  });

  it("defaults to automatic and exposes only implemented visualization types", async () => {
    apiMock.listPiTags.mockResolvedValue(paginated([piTagFixture]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    renderAt("/analises/visualizacao");

    const select = (await screen.findByTestId("visualization-select")) as HTMLSelectElement;
    expect(select.value).toBe("automatic");
    expect(Array.from(select.options).map((option) => option.textContent)).toEqual([
      "Automática",
      "Linha temporal",
      "Estados",
      "Histograma",
      "Boxplot",
      "Boxplot simplificado",
      "Dispersão",
      "Barras — último valor",
      "Valor único",
    ]);
    expect(select.labels?.[0]).toHaveTextContent("Visualização");
    expect(select.textContent).not.toMatch(/Parametrização|Comparação por períodos/i);
  });

  it("shows all original series in single value without a new query and preserves summary, CSV and dropped count", async () => {
    const tag = { ...piTagFixture, validation_status: "VALID" as const };
    apiMock.listPiTags.mockResolvedValue(paginated([tag]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockResolvedValue({
      ...TIME_SERIES,
      series: [
        {
          ...TIME_SERIES.series[0],
          points: [
            { timestamp: "2026-07-15T00:00:00Z", value: 10, good: true, questionable: false, substituted: false },
            { timestamp: "2026-07-15T00:02:00Z", value: "600", good: false, questionable: false, substituted: false },
          ],
        },
        TEXTUAL_SERIES,
        { ...TEXTUAL_SERIES, tag_id: 3, tag_name: "RB3.ENABLED", display_name: "Habilitado", points: [
          { timestamp: "2026-07-15T00:03:00Z", value: true, good: true, questionable: false, substituted: false },
        ] },
      ],
    });
    renderAt("/analises/visualizacao");
    await submitFirstAvailableTag();
    expect(await screen.findByTestId("numeric-chart")).toBeInTheDocument();
    const summary = screen.getByTestId("query-summary").textContent;
    expect(screen.getByTestId("metric-dropped")).toHaveTextContent("1");

    fireEvent.change(screen.getByTestId("visualization-select"), { target: { value: "singleValue" } });
    expect(screen.getAllByTestId("single-value-card-column")).toHaveLength(3);
    expect(screen.getByTestId("single-value-1")).toHaveTextContent("10");
    expect(screen.getByTestId("single-value-2")).toHaveTextContent("RUN");
    expect(screen.getByTestId("single-value-3")).toHaveTextContent("true");
    expect(screen.queryByTestId("chart-mixed-series")).not.toBeInTheDocument();
    expect(screen.getByTestId("query-summary").textContent).toBe(summary);
    expect(screen.getByTestId("metric-dropped")).toHaveTextContent("1");
    expect(screen.getByTestId("download-csv")).not.toBeDisabled();
    expect(apiMock.timeSeriesQuery).toHaveBeenCalledTimes(1);
  }, 30_000);

  it("switches between automatic, line and states without querying again or changing summary and CSV", async () => {
    const tag = { ...piTagFixture, validation_status: "VALID" as const };
    apiMock.listPiTags.mockResolvedValue(paginated([tag]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockResolvedValue({
      ...TIME_SERIES,
      series: [TIME_SERIES.series[0], TEXTUAL_SERIES],
    });
    renderAt("/analises/visualizacao");
    await submitFirstAvailableTag();

    expect(
      await screen.findByTestId("numeric-chart", {}, { timeout: 20_000 }),
    ).toBeInTheDocument();
    expect(screen.getByTestId("textual-chart")).toBeInTheDocument();
    const summaryBefore = screen.getByTestId("query-summary").textContent;
    expect(screen.getByTestId("metric-dropped")).toHaveTextContent("0");
    expect(screen.getByTestId("download-csv")).not.toBeDisabled();

    fireEvent.change(screen.getByTestId("visualization-select"), { target: { value: "line" } });
    expect(screen.getByTestId("numeric-chart")).toBeInTheDocument();
    expect(screen.queryByTestId("textual-chart")).not.toBeInTheDocument();
    expect(screen.getByTestId("chart-incompatible-visualization")).toHaveTextContent("Estado");
    expect(screen.getByTestId("chart-incompatible-visualization")).toHaveTextContent("Linha temporal");
    expect(screen.getByTestId("query-summary").textContent).toBe(summaryBefore);
    expect(screen.getByTestId("download-csv")).not.toBeDisabled();

    fireEvent.change(screen.getByTestId("visualization-select"), { target: { value: "states" } });
    expect(screen.queryByTestId("numeric-chart")).not.toBeInTheDocument();
    expect(screen.getByTestId("textual-chart")).toBeInTheDocument();
    expect(screen.getByTestId("chart-incompatible-visualization")).toHaveTextContent("Temperatura");
    expect(screen.getByTestId("chart-incompatible-visualization")).toHaveTextContent("Estados");
    expect(screen.getByTestId("query-summary").textContent).toBe(summaryBefore);
    expect(apiMock.timeSeriesQuery).toHaveBeenCalledTimes(1);
  }, 30_000);

  it("does not render an empty chart for a visualization with no compatible series", async () => {
    const tag = { ...piTagFixture, validation_status: "VALID" as const };
    apiMock.listPiTags.mockResolvedValue(paginated([tag]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockResolvedValue({ ...TIME_SERIES, series: [TEXTUAL_SERIES] });
    renderAt("/analises/visualizacao");
    await submitFirstAvailableTag();

    expect(await screen.findByTestId("textual-chart")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("visualization-select"), { target: { value: "line" } });
    expect(screen.queryByTestId("numeric-chart")).not.toBeInTheDocument();
    expect(screen.queryByTestId("textual-chart")).not.toBeInTheDocument();
    expect(screen.getByTestId("chart-incompatible-visualization")).toHaveTextContent(
      "Estados” ou “Automática",
    );
    expect(screen.queryByTestId("chart-no-data")).not.toBeInTheDocument();
  });

  it("requests the box plot directly and loads the temporal series only when needed", async () => {
    apiMock.listPiTags.mockResolvedValue(paginated([piTagFixture]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockResolvedValue(TIME_SERIES);
    renderAt("/analises/visualizacao");

    fireEvent.change(await screen.findByTestId("visualization-select"), { target: { value: "boxplot" } });
    await submitFirstAvailableTag();

    expect(await screen.findByText("Nenhuma amostra numérica atende aos filtros no período selecionado.")).toBeInTheDocument();
    expect(apiMock.timeSeriesBoxPlot).toHaveBeenCalledTimes(1);
    expect(apiMock.timeSeriesBoxPlot).toHaveBeenCalledWith(expect.objectContaining({ tag_ids: [1] }), expect.anything());
    expect(apiMock.timeSeriesQuery).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId("visualization-select"), { target: { value: "boxplotSimplified" } });
    expect(screen.getByRole("option", { name: "Boxplot simplificado", selected: true })).toBeInTheDocument();
    expect(screen.getByTestId("boxplot-charts")).toBeInTheDocument();
    expect(apiMock.timeSeriesBoxPlot).toHaveBeenCalledTimes(1);
    expect(apiMock.timeSeriesQuery).not.toHaveBeenCalled();

    fireEvent.change(screen.getByRole("combobox", { name: "Agrupamento:" }), { target: { value: "month" } });
    await waitFor(() => expect(apiMock.timeSeriesBoxPlot).toHaveBeenLastCalledWith(
      expect.objectContaining({ tag_ids: [1], group_by: "month" }), expect.anything(),
    ));

    fireEvent.change(screen.getByTestId("visualization-select"), { target: { value: "line" } });
    expect(await screen.findByTestId("numeric-chart")).toBeInTheDocument();
    expect(apiMock.timeSeriesQuery).toHaveBeenCalledTimes(1);
  });

  it.each(["boxplot", "boxplotSimplified"])("downloads the filtered CSV and workbook from the toolbar for %s", async (visualization) => {
    apiMock.listPiTags.mockResolvedValue(paginated([piTagFixture]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesBoxPlot.mockResolvedValue({
      start_time: TIME_SERIES.start_time,
      end_time: TIME_SERIES.end_time,
      timezone: "America/Sao_Paulo",
      group_by: "none",
      series: [{
        ...TIME_SERIES.series[0],
        buckets: [{
          key: "all", label: "Período inteiro", count: 2, min: 1.5, max: 2.5,
          q1: 1.75, median: 2, q3: 2.25, lower_whisker: 1.5, upper_whisker: 2.5,
          outliers: [], outlier_count: 0, outlier_percentage: 0,
        }],
      }],
      query_execution: { source: "raw_sql", duration_ms: 10, total_samples: 2, used_approximate_percentiles: true },
    });
    const workbook = new Blob(["xlsx"]);
    const csv = new Blob(["timestamp;value"]);
    apiMock.timeSeriesExportCsv.mockResolvedValue({ ok: true, blob: async () => csv });
    apiMock.timeSeriesExportXlsx
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockResolvedValueOnce({ ok: true, blob: async () => workbook });
    const download = vi.spyOn(csvUtils, "downloadBlob").mockImplementation(() => {});

    try {
      renderAt("/analises/visualizacao");
      const button = await screen.findByTestId("download-xlsx-filtered");
      const csvButton = screen.getByTestId("download-csv-filtered");
      expect(button).toBeDisabled();
      expect(csvButton).toBeDisabled();
      fireEvent.change(screen.getByTestId("visualization-select"), { target: { value: visualization } });
      await submitFirstAvailableTag();
      await waitFor(() => expect(button).toBeEnabled());
      expect(apiMock.timeSeriesQuery).not.toHaveBeenCalled();

      fireEvent.click(button);
      expect(await screen.findByText("Falha ao baixar o Excel (HTTP 500). Tente novamente.")).toBeInTheDocument();
      expect(download).not.toHaveBeenCalled();
      expect(apiMock.timeSeriesExportXlsx).toHaveBeenCalledWith(expect.objectContaining({
        tag_ids: [1],
        start_time: TIME_SERIES.start_time,
        end_time: TIME_SERIES.end_time,
        timezone: "America/Sao_Paulo",
        ignore_bad_quality: true,
      }));

      fireEvent.click(button);
      await waitFor(() => expect(download).toHaveBeenCalledWith(workbook, "exportacao_completa_pi.xlsx"));

      expect(csvButton).toBeEnabled();
      expect(screen.getByTestId("download-csv")).toBeDisabled();
      fireEvent.click(csvButton);
      await waitFor(() => expect(download).toHaveBeenCalledWith(csv, "exportacao_completa_pi.csv"));
      expect(apiMock.timeSeriesExportCsv).toHaveBeenCalledWith(expect.objectContaining({
        tag_ids: [1],
        start_time: TIME_SERIES.start_time,
        end_time: TIME_SERIES.end_time,
        timezone: "America/Sao_Paulo",
        ignore_bad_quality: true,
        layout: "long",
      }));
    } finally {
      download.mockRestore();
    }
  });

  it("switches to separate histograms and unit-grouped boxplots without a new query", async () => {
    const tag = { ...piTagFixture, validation_status: "VALID" as const };
    apiMock.listPiTags.mockResolvedValue(paginated([tag]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockResolvedValue({
      ...TIME_SERIES,
      series: [
        TIME_SERIES.series[0],
        {
          ...TIME_SERIES.series[0],
          tag_id: 3,
          tag_name: "RB3.PRESS",
          display_name: "Pressão",
          unit: "bar",
        },
        TEXTUAL_SERIES,
      ],
    });
    const bucket = {
      key: "all", label: "Período inteiro", bucket_start: TIME_SERIES.start_time,
      bucket_end: TIME_SERIES.end_time, count: 2, min: 1.5, lower_whisker: 1.5,
      q1: 1.75, median: 2, q3: 2.25, upper_whisker: 2.5, max: 2.5, iqr: 0.5,
      lower_fence: 1, upper_fence: 3, outlier_count: 0, outlier_percentage: 0,
      outliers: [], outliers_truncated: false,
    };
    apiMock.timeSeriesBoxPlot.mockResolvedValue({
      series: [
        { ...TIME_SERIES.series[0], buckets: [bucket] },
        { tag_id: 3, tag_name: "RB3.PRESS", display_name: "Pressão", unit: "bar", buckets: [bucket] },
      ],
      query_execution: { source: "raw_sql", duration_ms: 10, total_samples: 4, used_approximate_percentiles: true },
    });
    renderAt("/analises/visualizacao");
    await submitFirstAvailableTag();

    expect(await screen.findByTestId("numeric-chart")).toBeInTheDocument();
    const summaryBefore = screen.getByTestId("query-summary").textContent;

    fireEvent.change(screen.getByTestId("visualization-select"), {
      target: { value: "histogram" },
    });
    expect(screen.getAllByTestId("histogram-chart")).toHaveLength(2);
    expect(screen.queryByTestId("numeric-chart")).not.toBeInTheDocument();
    expect(screen.getByTestId("chart-incompatible-visualization")).toHaveTextContent(
      "Histograma",
    );
    expect(screen.getByTestId("chart-incompatible-visualization")).toHaveTextContent("Estado");
    expect(screen.getByTestId("query-summary").textContent).toBe(summaryBefore);
    expect(screen.getByTestId("metric-dropped")).toHaveTextContent("0");
    expect(screen.getByTestId("download-csv")).not.toBeDisabled();

    fireEvent.change(screen.getByTestId("visualization-select"), {
      target: { value: "boxplot" },
    });
    expect(await screen.findAllByTestId("boxplot-chart")).toHaveLength(2);
    expect(screen.queryByTestId("histogram-charts")).not.toBeInTheDocument();
    expect(screen.getByTestId("query-summary")).toHaveTextContent("Amostras reais (Box Plot)");
    expect(apiMock.timeSeriesQuery).toHaveBeenCalledTimes(1);
  });

  it("orients histogram and boxplot when only textual series are available", async () => {
    const tag = { ...piTagFixture, validation_status: "VALID" as const };
    apiMock.listPiTags.mockResolvedValue(paginated([tag]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockResolvedValue({ ...TIME_SERIES, series: [TEXTUAL_SERIES] });
    renderAt("/analises/visualizacao");
    await submitFirstAvailableTag();

    expect(await screen.findByTestId("textual-chart")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("visualization-select"), {
      target: { value: "histogram" },
    });
    expect(screen.queryByTestId("histogram-charts")).not.toBeInTheDocument();
    expect(screen.getByTestId("chart-incompatible-visualization")).toHaveTextContent("Histograma");
    expect(screen.queryByTestId("chart-no-data")).not.toBeInTheDocument();

    fireEvent.change(screen.getByTestId("visualization-select"), {
      target: { value: "boxplot" },
    });
    expect(await screen.findByText("Nenhuma amostra numérica atende aos filtros no período selecionado.")).toBeInTheDocument();
    expect(screen.queryByTestId("boxplot-chart")).not.toBeInTheDocument();
    fireEvent.change(screen.getByTestId("visualization-select"), {
      target: { value: "scatter" },
    });
    expect(screen.getByTestId("scatter-series-guidance")).toHaveTextContent("duas séries");
    expect(screen.queryByTestId("scatter-chart")).not.toBeInTheDocument();
    fireEvent.change(screen.getByTestId("visualization-select"), {
      target: { value: "bars" },
    });
    expect(screen.queryByTestId("latest-bars-charts")).not.toBeInTheDocument();
    expect(screen.queryByTestId("chart-no-data")).not.toBeInTheDocument();
    expect(apiMock.timeSeriesQuery).toHaveBeenCalledTimes(1);
  });

  it("switches to scatter and latest-value bars without querying or changing summary", async () => {
    const tag = { ...piTagFixture, validation_status: "VALID" as const };
    apiMock.listPiTags.mockResolvedValue(paginated([tag]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    const secondNumeric = {
      ...TIME_SERIES.series[0],
      tag_id: 3,
      tag_name: "RB3.PRESS",
      display_name: "Pressão",
      unit: "bar",
      points: [
        { timestamp: "2026-07-15T00:00:00Z", value: 10, good: true, questionable: false, substituted: false },
        { timestamp: "2026-07-15T00:01:00Z", value: 20, good: true, questionable: false, substituted: false },
      ],
    };
    apiMock.timeSeriesQuery.mockResolvedValue({
      ...TIME_SERIES,
      series: [TIME_SERIES.series[0], secondNumeric, TEXTUAL_SERIES],
    });
    renderAt("/analises/visualizacao");
    await submitFirstAvailableTag();

    expect(await screen.findByTestId("numeric-chart")).toBeInTheDocument();
    const summaryBefore = screen.getByTestId("query-summary").textContent;
    fireEvent.change(screen.getByTestId("visualization-select"), {
      target: { value: "scatter" },
    });
    expect(screen.getByTestId("scatter-series-guidance")).toHaveTextContent("explicitamente");
    expect(screen.queryByTestId("scatter-chart")).not.toBeInTheDocument();
    expect(screen.getByTestId("chart-incompatible-visualization")).toHaveTextContent("Estado");
    expect(screen.getByTestId("query-summary").textContent).toBe(summaryBefore);

    fireEvent.change(screen.getByTestId("visualization-select"), {
      target: { value: "bars" },
    });
    expect(screen.getAllByTestId("latest-bars-chart")).toHaveLength(2);
    expect(screen.queryByTestId("scatter-chart")).not.toBeInTheDocument();
    expect(screen.getByTestId("chart-incompatible-visualization")).toHaveTextContent(
      "Barras — último valor",
    );
    expect(screen.getByTestId("metric-dropped")).toHaveTextContent("0");
    expect(screen.getByTestId("download-csv")).not.toBeDisabled();
    expect(screen.getByTestId("query-summary").textContent).toBe(summaryBefore);
    expect(apiMock.timeSeriesQuery).toHaveBeenCalledTimes(1);
  });

  it("orients scatter when only one numeric series is available", async () => {
    const tag = { ...piTagFixture, validation_status: "VALID" as const };
    apiMock.listPiTags.mockResolvedValue(paginated([tag]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockResolvedValue(TIME_SERIES);
    renderAt("/analises/visualizacao");
    await submitFirstAvailableTag();
    expect(await screen.findByTestId("numeric-chart")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("visualization-select"), {
      target: { value: "scatter" },
    });
    expect(screen.getByTestId("scatter-series-guidance")).toHaveTextContent("mais uma");
    expect(screen.queryByTestId("scatter-chart")).not.toBeInTheDocument();
  });

  it("orients scatter for three series and insufficient coincident timestamps", async () => {
    const tag = { ...piTagFixture, validation_status: "VALID" as const };
    apiMock.listPiTags.mockResolvedValue(paginated([tag]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    const second = {
      ...TIME_SERIES.series[0],
      tag_id: 2,
      points: [
        { timestamp: "2026-07-15T00:00:00Z", value: 10, good: true, questionable: false, substituted: false },
      ],
    };
    apiMock.timeSeriesQuery.mockResolvedValue({
      ...TIME_SERIES,
      series: [TIME_SERIES.series[0], second, { ...second, tag_id: 3 }],
    });
    renderAt("/analises/visualizacao");
    await submitFirstAvailableTag();
    expect(await screen.findByTestId("numeric-chart")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("visualization-select"), {
      target: { value: "scatter" },
    });
    expect(screen.getByTestId("scatter-series-guidance")).toHaveTextContent("Foram encontradas 3");
  });

  it("explains that scatter series need matching timestamps without recommending interpolation", async () => {
    const tag = { ...piTagFixture, validation_status: "VALID" as const };
    apiMock.listPiTags.mockResolvedValue(paginated([tag]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockResolvedValue({
      ...TIME_SERIES,
      series: [
        { ...TIME_SERIES.series[0], points: [{ timestamp: "2026-07-15T00:00:00Z", value: 1, good: true, questionable: false, substituted: false }] },
        { ...TIME_SERIES.series[0], tag_id: 2, points: [{ timestamp: "2026-07-15T00:01:00Z", value: 2, good: true, questionable: false, substituted: false }] },
      ],
    });
    renderAt("/analises/visualizacao");
    await submitFirstAvailableTag();
    expect(await screen.findByTestId("numeric-chart")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("visualization-select"), {
      target: { value: "scatter" },
    });
    expect(screen.getByTestId("scatter-series-guidance")).toHaveTextContent("explicitamente");
    expect(screen.queryByTestId("scatter-chart")).not.toBeInTheDocument();
  });

  it("shows one state series and names excess textual series", async () => {
    const tag = { ...piTagFixture, validation_status: "VALID" as const };
    apiMock.listPiTags.mockResolvedValue(paginated([tag]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockResolvedValue({
      ...TIME_SERIES,
      series: [TEXTUAL_SERIES, { ...TEXTUAL_SERIES, tag_id: 3, display_name: "Modo" }],
    });
    renderAt("/analises/visualizacao");
    await submitFirstAvailableTag();

    expect(await screen.findByTestId("chart-multiple-textual")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("visualization-select"), { target: { value: "states" } });
    expect(screen.getByTestId("textual-chart")).toBeInTheDocument();
    expect(screen.getByTestId("chart-multiple-textual")).toHaveTextContent("Modo");
    expect(screen.getByTestId("metric-dropped")).toHaveTextContent("0");
  });

  it("keeps multiple numeric series together in line mode", async () => {
    const tag = { ...piTagFixture, validation_status: "VALID" as const };
    apiMock.listPiTags.mockResolvedValue(paginated([tag]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockResolvedValue({
      ...TIME_SERIES,
      series: [
        TIME_SERIES.series[0],
        { ...TIME_SERIES.series[0], tag_id: 2, display_name: "Pressão" },
      ],
    });
    renderAt("/analises/visualizacao");
    await submitFirstAvailableTag();

    expect(await screen.findByTestId("numeric-chart")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("visualization-select"), { target: { value: "line" } });
    expect(screen.getByTestId("numeric-chart")).toBeInTheDocument();
    expect(screen.getByTestId("metric-series")).toHaveTextContent("2");
    expect(screen.queryByTestId("chart-incompatible-visualization")).not.toBeInTheDocument();
  });

  it("orients states mode when only numeric series are available", async () => {
    const tag = { ...piTagFixture, validation_status: "VALID" as const };
    apiMock.listPiTags.mockResolvedValue(paginated([tag]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockResolvedValue(TIME_SERIES);
    renderAt("/analises/visualizacao");
    await submitFirstAvailableTag();

    expect(await screen.findByTestId("numeric-chart")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("visualization-select"), { target: { value: "states" } });
    expect(screen.queryByTestId("numeric-chart")).not.toBeInTheDocument();
    expect(screen.queryByTestId("textual-chart")).not.toBeInTheDocument();
    expect(screen.getByTestId("chart-incompatible-visualization")).toHaveTextContent(
      "Linha temporal” ou “Automática",
    );
    expect(screen.queryByTestId("chart-no-data")).not.toBeInTheDocument();
  });

  it("filters sections when the equipment changes", async () => {
    const otherEquipment = {
      id: 2,
      code: "RC4",
      name: "Outro equipamento",
      description: null,
      active: true,
      created_at: "2026-01-01T00:00:00",
      updated_at: "2026-01-01T00:00:00",
    };
    const sectionForOther = {
      id: 2,
      equipment_id: 2,
      code: "FORNO2",
      name: "Forno 2",
      description: null,
      active: true,
      created_at: "2026-01-01T00:00:00",
      updated_at: "2026-01-01T00:00:00",
    };
    apiMock.listEquipments.mockResolvedValue(paginated([equipmentFixture, otherEquipment]));
    apiMock.listSections.mockResolvedValue(paginated([sectionFixture, sectionForOther]));
    apiMock.listVariableTypes.mockResolvedValue(paginated([variableTypeFixture]));
    apiMock.listPiTags.mockResolvedValue(paginated([piTagFixture]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);

    renderAt("/analises/visualizacao");
    const equipmentSelect = (await screen.findByTestId("equipment-select")) as HTMLSelectElement;
    // Wait for sections to be loaded (we know they're in the page after the
    // loadLookups promise resolves).
    await waitFor(() => {
      expect(apiMock.listSections).toHaveBeenCalled();
    });
    setSelectValue(equipmentSelect, "2");

    await waitFor(() => {
      const sectionSelect = screen.getByTestId("section-select") as HTMLSelectElement;
      const options = Array.from(sectionSelect.options).map((o) => o.textContent);
      expect(options.some((text) => text && text.includes("FORNO2"))).toBe(true);
    });
  });

  it("blocks tags that are invalid or inactive", async () => {
    const validTag: PiTag = { ...piTagFixture, id: 1, validation_status: "VALID", active: true };
    const invalidTag: PiTag = { ...piTagFixture, id: 2, validation_status: "INVALID", active: true, pi_tag_name: "RB3.INVALID" };
    const errorTag: PiTag = { ...piTagFixture, id: 3, validation_status: "ERROR", active: true, pi_tag_name: "RB3.ERROR" };
    // The page filters active=false tags, so the inactive tag is omitted
    // from the listing. The test ensures VALID tags are selectable and the
    // others are not.
    apiMock.listPiTags.mockResolvedValue(paginated([validTag, invalidTag, errorTag]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    renderAt("/analises/visualizacao");
    await waitFor(() => {
      expect(screen.getByTestId("tag-option-3")).toBeInTheDocument();
    });
    const tagList = screen.getByTestId("tag-multi-select");
    const valid = within(tagList).getByTestId("tag-option-1");
    const invalid = within(tagList).getByTestId("tag-option-2");
    const error = within(tagList).getByTestId("tag-option-3");
    expect(valid.getAttribute("data-selectable")).toBe("true");
    expect(invalid.getAttribute("data-selectable")).toBe("false");
    expect(error.getAttribute("data-selectable")).toBe("false");
  });

  it("clears selected tags when the equipment filter changes", async () => {
    const otherEquipment = {
      id: 2,
      code: "RC4",
      name: "Outro equipamento",
      description: null,
      active: true,
      created_at: "2026-01-01T00:00:00",
      updated_at: "2026-01-01T00:00:00",
    };
    apiMock.listEquipments.mockResolvedValue(paginated([equipmentFixture, otherEquipment]));
    apiMock.listPiTags.mockResolvedValue(paginated([piTagFixture]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    renderAt("/analises/visualizacao");
    const initialSelect = (await screen.findByTestId("equipment-select")) as HTMLSelectElement;
    setSelectValue(initialSelect, "1");
    await waitFor(() => {
      expect((screen.getByTestId("equipment-select") as HTMLSelectElement).value).toBe("1");
    });
    const tagList = await screen.findByTestId("tag-multi-select");
    const tagItem = within(tagList).getByTestId("tag-option-1");
    fireEvent.click(tagItem);
    await waitFor(() => {
      expect(within(tagList).getByTestId("tag-option-1").getAttribute("data-selected")).toBe("true");
    });
    expect(within(tagList).getByTestId("tag-option-1")).toHaveClass("tag-multi-select-item-selected");
    const updatedSelect = (await screen.findByTestId("equipment-select")) as HTMLSelectElement;
    setSelectValue(updatedSelect, "2");
    await waitFor(() => {
      const after = (screen.getByTestId("equipment-select") as HTMLSelectElement).value;
      expect(after).toBe("2");
    });
    await waitFor(() => {
      expect(within(tagList).queryByTestId("tag-option-1")).toBeNull();
    });
  });

  it("blocks queries without a tag", async () => {
    apiMock.listPiTags.mockResolvedValue(paginated([]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    renderAt("/analises/visualizacao");
    const equipmentSelect = (await screen.findByTestId("equipment-select")) as HTMLSelectElement;
    setSelectValue(equipmentSelect, "1");
    const submit = await screen.findByTestId("filters-submit");
    fireEvent.click(submit);
    expect(await screen.findByTestId("filters-error")).toHaveTextContent("Selecione ao menos uma tag");
  });

  it("does not include configured steel type tag unless an active filter depends on it", async () => {
    const productionTag = { ...piTagFixture, validation_status: "VALID" as const };
    const steelTypeTag: PiTag = {
      ...piTagFixture,
      id: 2,
      section_id: 1,
      variable_type_id: 2,
      pi_tag_name: "RB3.STEEL_TYPE",
      display_name: "Tipo de Aço",
      data_type: "NON_NUMERIC",
      validation_status: "VALID",
    };
    apiMock.listPiTags.mockResolvedValue(paginated([productionTag, steelTypeTag]));
    apiMock.listSections.mockResolvedValue(paginated([{ ...sectionFixture, steel_type_tag_id: steelTypeTag.id }]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    let capturedParams: Record<string, unknown> | undefined;
    apiMock.timeSeriesQuery.mockImplementation(async (params) => {
      capturedParams = params;
      return TIME_SERIES;
    });

    renderAt("/analises/visualizacao");
    const equipmentSelect = await screen.findByTestId("equipment-select");
    fireEvent.change(equipmentSelect, { target: { value: "1" } });
    await waitFor(() => expect(screen.getByTestId("section-select")).not.toBeDisabled());
    const tagList = await screen.findByTestId("tag-multi-select");
    fireEvent.click(within(tagList).getByTestId("tag-option-1"));
    fireEvent.click(await screen.findByTestId("filters-submit"));
    await waitFor(() => expect(apiMock.timeSeriesQuery).toHaveBeenCalled());
    expect(capturedParams?.tag_ids).toEqual([1]);
  });

  it("does not expose legacy interpolation interval controls", async () => {
    const tag = { ...piTagFixture, validation_status: "VALID" as const };
    apiMock.listPiTags.mockResolvedValue(paginated([tag]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    renderAt("/analises/visualizacao");
    const equipmentSelect = (await screen.findByTestId("equipment-select")) as HTMLSelectElement;
    setSelectValue(equipmentSelect, "1");
    const tagList = await screen.findByTestId("tag-multi-select");
    const tagItem = within(tagList).getByTestId("tag-option-1");
    fireEvent.click(tagItem);
    expect(screen.queryByTestId("mode-interpolated")).toBeNull();
    expect(screen.queryByTestId("resolution-manual")).toBeNull();
    expect(screen.queryByTestId("interval-select")).toBeNull();
  });

  it("builds the request with UTC ISO timestamps and sends the right URL", async () => {
    const tag = { ...piTagFixture, validation_status: "VALID" as const };
    apiMock.listPiTags.mockResolvedValue(paginated([tag]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);

    let capturedParams: Record<string, unknown> | undefined;
    apiMock.timeSeriesQuery.mockImplementation(async (params) => {
      capturedParams = params;
      return TIME_SERIES;
    });

    renderAt("/analises/visualizacao");
    const equipmentSelect = (await screen.findByTestId("equipment-select")) as HTMLSelectElement;
    setSelectValue(equipmentSelect, "1");
    const tagList = await screen.findByTestId("tag-multi-select");
    fireEvent.click(within(tagList).getByTestId("tag-option-1"));
    fireEvent.click(await screen.findByTestId("filters-submit"));
    await waitFor(() => {
      expect(apiMock.timeSeriesQuery).toHaveBeenCalled();
    });
    expect(capturedParams).toBeDefined();
    expect(capturedParams?.tag_ids).toEqual([1]);
    expect(typeof capturedParams?.start_time).toBe("string");
    expect(typeof capturedParams?.end_time).toBe("string");
    expect(String(capturedParams?.start_time)).toMatch(/T.*Z$/);
    expect(String(capturedParams?.end_time)).toMatch(/T.*Z$/);
    expect(capturedParams?.mode).toBe("recorded");
  });

  it("cancels the previous request when a new one is issued", async () => {
    const tag = { ...piTagFixture, validation_status: "VALID" as const };
    apiMock.listPiTags.mockResolvedValue(paginated([tag]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);

    const abortSignals: AbortSignal[] = [];
    const pendingResolvers: Array<(value: TimeSeries) => void> = [];
    apiMock.timeSeriesQuery.mockImplementation(async (_params, signal) => {
      if (signal) abortSignals.push(signal);
      return new Promise<TimeSeries>((resolve) => {
        pendingResolvers.push(resolve);
      });
    });

    renderAt("/analises/visualizacao");
    const equipmentSelect = (await screen.findByTestId("equipment-select")) as HTMLSelectElement;
    setSelectValue(equipmentSelect, "1");
    const tagList = await screen.findByTestId("tag-multi-select");
    fireEvent.click(within(tagList).getByTestId("tag-option-1"));
    const submit = await screen.findByTestId("filters-submit");
    fireEvent.click(submit);
    // Yield to allow the first request to start
    await new Promise((r) => setTimeout(r, 0));
    expect(abortSignals.length).toBe(1);
    // Reset the button state by resolving the first request
    pendingResolvers[0](TIME_SERIES);
    await waitFor(() => {
      expect(submit).not.toBeDisabled();
    });
    fireEvent.click(submit);
    await waitFor(() => {
      expect(abortSignals.length).toBeGreaterThanOrEqual(2);
    });
    // The first signal should have been aborted
    expect(abortSignals[0]?.aborted).toBe(true);
  });

  it("shows error state when the backend returns an error", async () => {
    const tag = { ...piTagFixture, validation_status: "VALID" as const };
    apiMock.listPiTags.mockResolvedValue(paginated([tag]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockRejectedValue(
      Object.assign(new Error("Falha timeout"), {
        status: 504,
        code: "PI_TIMEOUT",
      }),
    );
    renderAt("/analises/visualizacao");
    const equipmentSelect = (await screen.findByTestId("equipment-select")) as HTMLSelectElement;
    setSelectValue(equipmentSelect, "1");
    const tagList = await screen.findByTestId("tag-multi-select");
    fireEvent.click(within(tagList).getByTestId("tag-option-1"));
    fireEvent.click(await screen.findByTestId("filters-submit"));
    const error = await screen.findByTestId("chart-error");
    expect(error.textContent).toContain("Falha timeout");
  });

  describe("cancelamento de consulta", () => {
    const tag = { ...piTagFixture, validation_status: "VALID" as const };

    beforeEach(() => {
      vi.clearAllMocks();
      apiMock.listPiTags.mockResolvedValue(paginated([tag]));
      apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    });

    async function startQuery() {
      renderAt("/analises/visualizacao");
      const equipmentSelect = (await screen.findByTestId("equipment-select")) as HTMLSelectElement;
      setSelectValue(equipmentSelect, "1");
      const tagList = await screen.findByTestId("tag-multi-select");
      fireEvent.click(within(tagList).getByTestId("tag-option-1"));
      fireEvent.click(await screen.findByTestId("filters-submit"));
      await new Promise((r) => setTimeout(r, 50));
      return screen.getByTestId("filters-cancel");
    }

    it("botao possui type='button'", async () => {
      apiMock.timeSeriesQuery.mockReturnValue(new Promise(() => {}));
      renderAt("/analises/visualizacao");
      const equipmentSelect = (await screen.findByTestId("equipment-select")) as HTMLSelectElement;
      setSelectValue(equipmentSelect, "1");
      const tagList = await screen.findByTestId("tag-multi-select");
      fireEvent.click(within(tagList).getByTestId("tag-option-1"));
      fireEvent.click(await screen.findByTestId("filters-submit"));
      const cancelBtn = await screen.findByTestId("filters-cancel");
      expect(cancelBtn.getAttribute("type")).toBe("button");
    });

    it("um clique gera um POST e o botao fica desabilitado", async () => {
      apiMock.timeSeriesQuery.mockReturnValue(new Promise(() => {}));
      apiMock.cancelQuery.mockResolvedValue({ query_id: "x", cancelled: true });
      const cancelBtn = await startQuery();
      expect(cancelBtn).not.toBeDisabled();
      fireEvent.click(cancelBtn);
      await new Promise((r) => setTimeout(r, 50));
      expect(apiMock.cancelQuery).toHaveBeenCalledTimes(1);
      expect(cancelBtn).toBeDisabled();
      expect(cancelBtn.textContent).toBe("Cancelando...");
    });

    it("varios cliques rapidos geram somente um POST", async () => {
      apiMock.timeSeriesQuery.mockReturnValue(new Promise(() => {}));
      apiMock.cancelQuery.mockResolvedValue({ query_id: "x", cancelled: true });
      const cancelBtn = await startQuery();
      fireEvent.click(cancelBtn);
      fireEvent.click(cancelBtn);
      fireEvent.click(cancelBtn);
      await new Promise((r) => setTimeout(r, 50));
      expect(apiMock.cancelQuery).toHaveBeenCalledTimes(1);
    });

    it("AbortError nao gera segundo POST", async () => {
      apiMock.timeSeriesQuery.mockImplementation(
        (_params: unknown, signal?: AbortSignal) =>
          new Promise((_resolve, reject) => {
            if (signal) {
              signal.addEventListener("abort", () => {
                reject(new DOMException("Aborted", "AbortError"));
              });
            }
          }),
      );
      apiMock.cancelQuery.mockResolvedValue({ query_id: "x", cancelled: true });
      const cancelBtn = await startQuery();
      fireEvent.click(cancelBtn);
      await new Promise((r) => setTimeout(r, 100));
      expect(apiMock.cancelQuery).toHaveBeenCalledTimes(1);
      const error = await screen.findByTestId("chart-error");
      expect(error.textContent).toContain("Consulta cancelada");
    });

    it("consulta concluida nao pode ser cancelada", async () => {
      apiMock.timeSeriesQuery
        .mockResolvedValueOnce(TIME_SERIES)
        .mockReturnValueOnce(new Promise(() => {}));
      apiMock.cancelQuery.mockResolvedValue({ query_id: "x", cancelled: true });
      renderAt("/analises/visualizacao");
      const equipmentSelect = (await screen.findByTestId("equipment-select")) as HTMLSelectElement;
      setSelectValue(equipmentSelect, "1");
      const tagList = await screen.findByTestId("tag-multi-select");
      fireEvent.click(within(tagList).getByTestId("tag-option-1"));
      fireEvent.click(await screen.findByTestId("filters-submit"));
      await waitFor(() => expect(screen.queryByTestId("filters-cancel")).toBeNull());
      expect(screen.queryByTestId("filters-cancel")).toBeNull();
      fireEvent.click(await screen.findByTestId("filters-submit"));
      const cancelBtn = await screen.findByTestId("filters-cancel");
      expect(cancelBtn).toBeTruthy();
    });

    it("cliques apos primeiro sao ignorados (sem novo POST)", async () => {
      apiMock.timeSeriesQuery.mockImplementation(
        (_params: unknown, signal?: AbortSignal) =>
          new Promise((_resolve, reject) => {
            if (signal) {
              signal.addEventListener("abort", () => {
                reject(new DOMException("Aborted", "AbortError"));
              });
            }
          }),
      );
      apiMock.cancelQuery.mockResolvedValue({ query_id: "x", cancelled: true });
      const cancelBtn = await startQuery();
      fireEvent.click(cancelBtn);
      await new Promise((r) => setTimeout(r, 100));
      expect(apiMock.cancelQuery).toHaveBeenCalledTimes(1);
      const error = await screen.findByTestId("chart-error");
      expect(error.textContent).toContain("Consulta cancelada");
    });

    it("falha no endpoint ainda aborta o fetch local e mostra consulta cancelada", async () => {
      apiMock.timeSeriesQuery.mockImplementation(
        (_params: unknown, signal?: AbortSignal) =>
          new Promise((_resolve, reject) => {
            if (signal) {
              signal.addEventListener("abort", () => {
                reject(new DOMException("Aborted", "AbortError"));
              });
            }
          }),
      );
      apiMock.cancelQuery.mockRejectedValue(new Error("Network error"));
      const cancelBtn = await startQuery();
      fireEvent.click(cancelBtn);
      await new Promise((r) => setTimeout(r, 200));
      expect(apiMock.cancelQuery).toHaveBeenCalledTimes(1);
      await waitFor(() => {
        expect(screen.getByTestId("chart-error").textContent).toContain("Consulta cancelada");
      });
    });
  });

  it("shows partial-results panel when the response has per-series errors", async () => {
    const tag = { ...piTagFixture, validation_status: "VALID" as const };
    apiMock.listPiTags.mockResolvedValue(paginated([tag]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockResolvedValue({
      ...TIME_SERIES,
      errors: [{ tag_id: 999, code: "PI_UNAVAILABLE", message: "Falha remota" }],
    });
    renderAt("/analises/visualizacao");
    const equipmentSelect = (await screen.findByTestId("equipment-select")) as HTMLSelectElement;
    setSelectValue(equipmentSelect, "1");
    const tagList = await screen.findByTestId("tag-multi-select");
    fireEvent.click(within(tagList).getByTestId("tag-option-1"));
    fireEvent.click(await screen.findByTestId("filters-submit"));
    const panel = await screen.findByTestId("partial-results");
    expect(panel.textContent).toContain("Resultado parcial");
  });

  it("identifies an individually mixed tag without blocking a valid numeric tag", async () => {
    const tag = { ...piTagFixture, validation_status: "VALID" as const };
    apiMock.listPiTags.mockResolvedValue(paginated([tag]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockResolvedValue({
      ...TIME_SERIES,
      series: [
        {
          ...TIME_SERIES.series[0],
          points: [
            { timestamp: "2026-07-15T00:00:00Z", value: 600, good: true, questionable: false, substituted: false },
            { timestamp: "2026-07-15T00:01:00Z", value: "600", good: true, questionable: false, substituted: false },
          ],
        },
        {
          ...TIME_SERIES.series[0],
          tag_id: 2,
          tag_name: "RB3.PRESS",
          display_name: "Pressao",
          points: [
            { timestamp: "2026-07-15T00:00:00Z", value: 10.5, good: true, questionable: false, substituted: false },
          ],
        },
      ],
    });

    renderAt("/analises/visualizacao");
    await submitFirstAvailableTag();

    expect(await screen.findByTestId("numeric-chart")).toBeInTheDocument();
    const warning = await screen.findByTestId("chart-mixed-series");
    expect(warning).toHaveTextContent("Temperatura");
    expect(screen.queryByTestId("chart-mixed-types")).not.toBeInTheDocument();
  });

  it("does not show a mixed-series alert when the textual value is discarded", async () => {
    const tag = { ...piTagFixture, validation_status: "VALID" as const };
    apiMock.listPiTags.mockResolvedValue(paginated([tag]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockResolvedValue({
      ...TIME_SERIES,
      series: [
        {
          ...TIME_SERIES.series[0],
          display_name: "Temperatura da Tira",
          points: [
            { timestamp: "2026-07-16T10:00:00Z", value: 750, good: true, questionable: false, substituted: false },
            { timestamp: "2026-07-16T10:01:00Z", value: "Shutdown", good: false, questionable: true, substituted: false },
            { timestamp: "2026-07-16T10:02:00Z", value: 752, good: true, questionable: false, substituted: false },
          ],
        },
      ],
    });

    renderAt("/analises/visualizacao");
    await submitFirstAvailableTag();

    expect(await screen.findByTestId("numeric-chart")).toBeInTheDocument();
    expect(screen.queryByTestId("chart-mixed-series")).not.toBeInTheDocument();
    expect(screen.queryByTestId("textual-chart")).not.toBeInTheDocument();
  });

  it("renders separate numeric and state charts for different tag types", async () => {
    const tag = { ...piTagFixture, validation_status: "VALID" as const };
    apiMock.listPiTags.mockResolvedValue(paginated([tag]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockResolvedValue({
      ...TIME_SERIES,
      series: [
        TIME_SERIES.series[0],
        {
          ...TIME_SERIES.series[0],
          tag_id: 2,
          tag_name: "RB3.STATE",
          display_name: "Estado",
          unit: null,
          points: [
            { timestamp: "2026-07-15T00:00:00Z", value: "600", good: true, questionable: false, substituted: false },
            { timestamp: "2026-07-15T00:01:00Z", value: "P304I", good: true, questionable: false, substituted: false },
          ],
        },
      ],
    });

    renderAt("/analises/visualizacao");
    await submitFirstAvailableTag();

    expect(await screen.findByTestId("numeric-chart")).toBeInTheDocument();
    expect(screen.getByTestId("textual-chart")).toBeInTheDocument();
    expect(screen.getByText("Séries numéricas")).toBeInTheDocument();
    expect(screen.getByText("Estados", { selector: "h5" })).toBeInTheDocument();
    expect(screen.queryByTestId("chart-mixed-types")).not.toBeInTheDocument();
  });

  it("renders only the state chart for a single textual series", async () => {
    const tag = { ...piTagFixture, validation_status: "VALID" as const };
    apiMock.listPiTags.mockResolvedValue(paginated([tag]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockResolvedValue({
      ...TIME_SERIES,
      series: [
        {
          ...TIME_SERIES.series[0],
          tag_name: "RB3.STATE",
          display_name: "Estado",
          unit: null,
          points: [
            { timestamp: "2026-07-15T00:00:00Z", value: "600", good: true, questionable: false, substituted: false },
          ],
        },
      ],
    });

    renderAt("/analises/visualizacao");
    await submitFirstAvailableTag();

    expect(await screen.findByTestId("textual-chart")).toBeInTheDocument();
    expect(screen.queryByTestId("numeric-chart")).not.toBeInTheDocument();
  });

  it("keeps numeric data visible when multiple textual tags exceed the limit", async () => {
    const tag = { ...piTagFixture, validation_status: "VALID" as const };
    apiMock.listPiTags.mockResolvedValue(paginated([tag]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    const textual = {
      ...TIME_SERIES.series[0],
      tag_id: 2,
      tag_name: "RB3.STATE",
      display_name: "Estado",
      unit: null,
      points: [
        { timestamp: "2026-07-15T00:00:00Z", value: "RUN", good: true, questionable: false, substituted: false },
      ],
    };
    apiMock.timeSeriesQuery.mockResolvedValue({
      ...TIME_SERIES,
      series: [
        TIME_SERIES.series[0],
        textual,
        { ...textual, tag_id: 3, tag_name: "RB3.MODE", display_name: "Modo" },
      ],
    });

    renderAt("/analises/visualizacao");
    await submitFirstAvailableTag();

    expect(await screen.findByTestId("numeric-chart")).toBeInTheDocument();
    expect(screen.queryByTestId("textual-chart")).not.toBeInTheDocument();
    expect(screen.getByTestId("chart-multiple-textual")).toHaveTextContent(
      "Selecione somente uma tag textual",
    );
  });

  it("enables the CSV download button only after a successful query", async () => {
    const tag = { ...piTagFixture, validation_status: "VALID" as const };
    apiMock.listPiTags.mockResolvedValue(paginated([tag]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockResolvedValue(TIME_SERIES);
    renderAt("/analises/visualizacao");
    const csvBefore = await screen.findByTestId("download-csv");
    expect(csvBefore).toBeDisabled();
    const equipmentSelect = (await screen.findByTestId("equipment-select")) as HTMLSelectElement;
    setSelectValue(equipmentSelect, "1");
    const tagList = await screen.findByTestId("tag-multi-select");
    fireEvent.click(within(tagList).getByTestId("tag-option-1"));
    fireEvent.click(await screen.findByTestId("filters-submit"));
    await waitFor(() => {
      expect(screen.getByTestId("download-csv")).not.toBeDisabled();
    });
    expect(screen.getByTestId("numeric-chart")).toBeInTheDocument();
    expect(screen.queryByTestId("textual-chart")).not.toBeInTheDocument();
  });

  it("shows the not configured warning when the backend reports it", async () => {
    apiMock.listPiTags.mockResolvedValue(paginated([piTagFixture]));
    apiMock.piHealth.mockResolvedValue(notConfiguredHealthFixture);
    renderAt("/analises/visualizacao");
    expect(await screen.findByTestId("pi-not-configured-warning")).toBeInTheDocument();
  });

  it("allows more than two distinct units", async () => {
    const tagA = { ...piTagFixture, id: 1, engineering_unit: "C", validation_status: "VALID" as const };
    const tagB = { ...piTagFixture, id: 2, engineering_unit: "bar", pi_tag_name: "RB3.PRESS", display_name: "Pressao", validation_status: "VALID" as const };
    const tagC = { ...piTagFixture, id: 3, engineering_unit: "%", pi_tag_name: "RB3.TORQUE", display_name: "Torque", validation_status: "VALID" as const };
    apiMock.listPiTags.mockResolvedValue(paginated([tagA, tagB, tagC]));
    apiMock.timeSeriesQuery.mockResolvedValue(TIME_SERIES);
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    renderAt("/analises/visualizacao");
    const equipmentSelect = (await screen.findByTestId("equipment-select")) as HTMLSelectElement;
    setSelectValue(equipmentSelect, "1");
    const tagList = await screen.findByTestId("tag-multi-select");
    fireEvent.click(within(tagList).getByTestId("tag-option-1"));
    fireEvent.click(within(tagList).getByTestId("tag-option-2"));
    fireEvent.click(within(tagList).getByTestId("tag-option-3"));
    fireEvent.click(await screen.findByTestId("filters-submit"));
    expect(await screen.findByTestId("numeric-chart")).toBeInTheDocument();
    expect(screen.queryByTestId("filters-error")).not.toBeInTheDocument();
  });

  it("starts with the one-hour preset and exposes only preset, absolute and relative periods", async () => {
    apiMock.listPiTags.mockResolvedValue(paginated([piTagFixture]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    renderAt("/analises/visualizacao");

    const kind = (await screen.findByTestId("period-kind")) as HTMLSelectElement;
    expect(kind.value).toBe("preset");
    expect(Array.from(kind.options).map((option) => option.textContent)).toEqual([
      "Predefinido", "Absoluto", "Relativo",
    ]);
    expect((screen.getByTestId("period-preset") as HTMLSelectElement).value).toBe("PT1H");
    expect(screen.getByTestId("time-period-timezone")).toHaveTextContent("America/Sao_Paulo");
    expect(within(screen.getByTestId("period-kind")).queryByText(/cíclic/i)).not.toBeInTheDocument();
  });

  it("sends an absolute Sao Paulo period as the correct UTC instants", async () => {
    const tag = { ...piTagFixture, validation_status: "VALID" as const };
    apiMock.listPiTags.mockResolvedValue(paginated([tag]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockResolvedValue(TIME_SERIES);
    renderAt("/analises/visualizacao");

    fireEvent.change(await screen.findByTestId("period-kind"), { target: { value: "absolute" } });
    fireEvent.change(screen.getByTestId("absolute-start"), { target: { value: "2026-07-17T10:30" } });
    fireEvent.change(screen.getByTestId("absolute-end"), { target: { value: "2026-07-17T11:45" } });
    const equipment = await screen.findByTestId("equipment-select");
    fireEvent.change(equipment, { target: { value: "1" } });
    const tagList = await screen.findByTestId("tag-multi-select");
    fireEvent.click(within(tagList).getByTestId("tag-option-1"));
    fireEvent.click(screen.getByTestId("filters-submit"));

    await waitFor(() => expect(apiMock.timeSeriesQuery).toHaveBeenCalledTimes(1));
    expect(apiMock.timeSeriesQuery.mock.calls[0][0]).toMatchObject({
      start_time: "2026-07-17T13:30:00.000Z",
      end_time: "2026-07-17T14:45:00.000Z",
    });
    expect(await screen.findByTestId("query-summary")).toHaveTextContent("10:30:00");
    expect(screen.getByTestId("query-summary")).toHaveTextContent("11:45:00");
  });

  it("shows inline validation and disables consultation for an invalid absolute period", async () => {
    apiMock.listPiTags.mockResolvedValue(paginated([piTagFixture]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    renderAt("/analises/visualizacao");

    fireEvent.change(await screen.findByTestId("period-kind"), { target: { value: "absolute" } });
    fireEvent.change(screen.getByTestId("absolute-start"), { target: { value: "2026-07-17T12:00" } });
    fireEvent.change(screen.getByTestId("absolute-end"), { target: { value: "2026-07-17T11:00" } });
    expect(screen.getByTestId("time-period-error")).toHaveTextContent("posterior");
    expect(screen.getByTestId("absolute-start")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByTestId("filters-submit")).toBeDisabled();
    expect(apiMock.timeSeriesQuery).not.toHaveBeenCalled();
  });

  it("edits the period without a new request or clearing the last successful result", async () => {
    const tag = { ...piTagFixture, validation_status: "VALID" as const };
    apiMock.listPiTags.mockResolvedValue(paginated([tag]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockResolvedValue(TIME_SERIES);
    renderAt("/analises/visualizacao");
    await submitFirstAvailableTag();
    expect(await screen.findByTestId("numeric-chart")).toBeInTheDocument();
    const summary = screen.getByTestId("query-summary").textContent;

    fireEvent.change(screen.getByTestId("period-kind"), { target: { value: "relative" } });
    fireEvent.change(screen.getByTestId("relative-amount"), { target: { value: "3" } });
    fireEvent.change(screen.getByTestId("relative-unit"), { target: { value: "day" } });

    expect(screen.getByTestId("numeric-chart")).toBeInTheDocument();
    expect(screen.getByTestId("query-summary").textContent).toBe(summary);
    expect(apiMock.timeSeriesQuery).toHaveBeenCalledTimes(1);
  });

  it("uses Base Cíclica by default and orders available and future models alphabetically", async () => {
    apiMock.listPiTags.mockResolvedValue(paginated([piTagFixture]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    renderAt("/analises/visualizacao");

    const model = (await screen.findByTestId("analysis-model")) as HTMLSelectElement;
    expect(model.value).toBe("cyclic");
    expect(Array.from(model.options).map((option) => option.textContent)).toEqual([
      "Base Cíclica",
      "Base Unidade",
      "Base OEE — Disponível em uma fase futura.",
      "Base Paradas — Disponível em uma fase futura.",
      "Base Qualidade — Disponível em uma fase futura.",
    ]);
    expect(model.options[0].disabled).toBe(false);
    expect(model.options[1].disabled).toBe(false);
    expect(model.options[2].disabled).toBe(true);
    expect(model.options[3].disabled).toBe(true);
    expect(model.options[4].disabled).toBe(true);
    expect(screen.getByLabelText("Máquina")).toBe(screen.getByTestId("equipment-select"));
    expect(screen.queryByLabelText(/Métrica de análise/i)).not.toBeInTheDocument();

    // Base Cíclica é o estado inicial e oculta a regra de análise.
    expect(screen.queryByTestId("time-analysis-rule-select")).toBeNull();

    // Base Unidade mantém o comportamento anterior da regra de análise.
    fireEvent.change(model, { target: { value: "unit" } });
    expect(model.value).toBe("unit");
    const ruleSelect = screen.getByTestId("time-analysis-rule-select") as HTMLSelectElement;
    expect(ruleSelect.value).toBe("MEDIA");
  });

  it("faz a primeira consulta com Base Cíclica sem consultar antes da interação", async () => {
    apiMock.listPiTags.mockResolvedValue(paginated([{ ...piTagFixture, validation_status: "VALID" as const }]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockResolvedValue(TIME_SERIES);
    renderAt("/analises/visualizacao");

    const model = (await screen.findByTestId("analysis-model")) as HTMLSelectElement;
    expect(model.value).toBe("cyclic");
    expect(apiMock.timeSeriesQuery).not.toHaveBeenCalled();

    await submitFirstAvailableTag();
    await waitFor(() => expect(apiMock.timeSeriesQuery).toHaveBeenCalledTimes(1));
    expect(model.value).toBe("cyclic");
  });

  it("accepts different units on the same manual line axis", async () => {
    const temperature = { ...piTagFixture, id: 1, data_type: "NUMERIC" as const, engineering_unit: "°C", validation_status: "VALID" as const };
    const pressure = { ...temperature, id: 2, pi_tag_name: "RB3.PRESS", display_name: "Pressão", engineering_unit: "bar" };
    apiMock.listPiTags.mockResolvedValue(paginated([temperature, pressure]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockResolvedValue({ ...TIME_SERIES, series: [TIME_SERIES.series[0], { ...TIME_SERIES.series[0], tag_id: 2, tag_name: "RB3.PRESS", display_name: "Pressão", unit: "bar" }] });
    renderAt("/analises/visualizacao");
    fireEvent.change(await screen.findByTestId("equipment-select"), { target: { value: "1" } });
    const list = await screen.findByTestId("tag-multi-select");
    fireEvent.click(within(list).getByTestId("tag-option-1"));
    fireEvent.click(within(list).getByTestId("tag-option-2"));
    await waitFor(() => expect(screen.getByTestId("line-axis-2")).toHaveValue("secondary"));

    fireEvent.change(screen.getByTestId("line-axis-2"), { target: { value: "primary" } });
    expect(screen.queryByTestId("series-assignment-errors")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("filters-submit"));
    await waitFor(() => expect(apiMock.timeSeriesQuery).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByTestId("line-axis-1"), { target: { value: "secondary" } });
    expect(apiMock.timeSeriesQuery).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("query-summary")).toBeInTheDocument();
    expect(screen.getByTestId("download-csv")).not.toBeDisabled();
  });

  it("uses explicit scatter X and Y despite reversed API order and preserves them without a new query", async () => {
    const first = { ...piTagFixture, id: 1, data_type: "NUMERIC" as const, validation_status: "VALID" as const };
    const second = { ...first, id: 2, pi_tag_name: "RB3.PRESS", display_name: "Pressão", engineering_unit: "bar" };
    const secondSeries = { ...TIME_SERIES.series[0], tag_id: 2, tag_name: "RB3.PRESS", display_name: "Pressão", unit: "bar" };
    apiMock.listPiTags.mockResolvedValue(paginated([first, second]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockResolvedValue({ ...TIME_SERIES, series: [secondSeries, TIME_SERIES.series[0]] });
    renderAt("/analises/visualizacao");
    fireEvent.change(await screen.findByTestId("equipment-select"), { target: { value: "1" } });
    const list = await screen.findByTestId("tag-multi-select");
    fireEvent.click(within(list).getByTestId("tag-option-1"));
    fireEvent.click(within(list).getByTestId("tag-option-2"));
    fireEvent.click(screen.getByTestId("filters-submit"));
    expect(await screen.findByTestId("numeric-chart")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("visualization-select"), { target: { value: "scatter" } });
    await waitFor(() => expect(screen.getByTestId("scatter-x")).toHaveValue("1"));
    expect(screen.getByTestId("scatter-y")).toHaveValue("2");
    expect(screen.getByTestId("scatter-summary")).toHaveTextContent("Eixo X: Temperatura");
    expect(screen.getByTestId("scatter-summary")).toHaveTextContent("Eixo Y: Pressão");

    fireEvent.change(screen.getByTestId("scatter-y"), { target: { value: "" } });
    fireEvent.change(screen.getByTestId("scatter-x"), { target: { value: "2" } });
    fireEvent.change(screen.getByTestId("scatter-y"), { target: { value: "1" } });
    expect(screen.getByTestId("scatter-summary")).toHaveTextContent("Eixo X: Pressão");
    expect(screen.getByTestId("scatter-summary")).toHaveTextContent("Eixo Y: Temperatura");
    expect(apiMock.timeSeriesQuery).toHaveBeenCalledTimes(1);
  });

  it("clears a removed scatter role without silently selecting another tag", async () => {
    const first = { ...piTagFixture, id: 1, data_type: "NUMERIC" as const, validation_status: "VALID" as const };
    const second = { ...first, id: 2, pi_tag_name: "RB3.PRESS", display_name: "Pressão", engineering_unit: "bar" };
    apiMock.listPiTags.mockResolvedValue(paginated([first, second]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockResolvedValue({ ...TIME_SERIES, series: [TIME_SERIES.series[0], { ...TIME_SERIES.series[0], tag_id: 2, display_name: "Pressão" }] });
    renderAt("/analises/visualizacao");
    fireEvent.change(await screen.findByTestId("equipment-select"), { target: { value: "1" } });
    const list = await screen.findByTestId("tag-multi-select");
    fireEvent.click(within(list).getByTestId("tag-option-1"));
    fireEvent.click(within(list).getByTestId("tag-option-2"));
    fireEvent.click(screen.getByTestId("filters-submit"));
    await screen.findByTestId("numeric-chart");
    fireEvent.change(screen.getByTestId("visualization-select"), { target: { value: "scatter" } });
    await waitFor(() => expect(screen.getByTestId("scatter-x")).toHaveValue("1"));
    fireEvent.click(within(list).getByTestId("tag-option-1"));
    await waitFor(() => expect(screen.getByTestId("scatter-x")).toHaveValue(""));
    expect(screen.getByTestId("scatter-y")).toHaveValue("2");
    expect(screen.queryByTestId("scatter-chart")).not.toBeInTheDocument();
    expect(apiMock.timeSeriesQuery).toHaveBeenCalledTimes(1);
  });

  it("reorders single-value cards without changing API calls, summary, counters or CSV", async () => {
    const first = { ...piTagFixture, id: 1, data_type: "NUMERIC" as const, validation_status: "VALID" as const };
    const second = { ...first, id: 2, pi_tag_name: "RB3.PRESS", display_name: "Pressão" };
    apiMock.listPiTags.mockResolvedValue(paginated([first, second]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockResolvedValue({ ...TIME_SERIES, series: [TIME_SERIES.series[0], { ...TIME_SERIES.series[0], tag_id: 2, tag_name: "RB3.PRESS", display_name: "Pressão" }] });
    renderAt("/analises/visualizacao");
    fireEvent.change(await screen.findByTestId("equipment-select"), { target: { value: "1" } });
    const list = await screen.findByTestId("tag-multi-select");
    fireEvent.click(within(list).getByTestId("tag-option-1"));
    fireEvent.click(within(list).getByTestId("tag-option-2"));
    fireEvent.click(screen.getByTestId("filters-submit"));
    await screen.findByTestId("numeric-chart");
    fireEvent.change(screen.getByTestId("visualization-select"), { target: { value: "singleValue" } });
    const summary = screen.getByTestId("query-summary").textContent;
    expect(screen.getAllByTestId("single-value-card-column")[0]).toHaveTextContent("Temperatura");
    fireEvent.click(screen.getByTestId("move-up-2"));
    expect(screen.getAllByTestId("single-value-card-column")[0]).toHaveTextContent("Pressão");
    expect(screen.getByTestId("query-summary").textContent).toBe(summary);
    expect(screen.getByTestId("metric-dropped")).toHaveTextContent("0");
    expect(screen.getByTestId("download-csv")).not.toBeDisabled();
    expect(apiMock.timeSeriesQuery).toHaveBeenCalledTimes(1);
  });

  it("removes metrics display from Base Cíclica and provides them in Base Unidade", async () => {
    apiMock.listPiTags.mockResolvedValue(paginated([piTagFixture]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    renderAt("/analises/visualizacao");
    expect(screen.queryByTestId("analysis-metric")).not.toBeInTheDocument();
    expect(screen.queryByTestId("metric-results")).not.toBeInTheDocument();

    const model = (await screen.findByTestId("analysis-model")) as HTMLSelectElement;
    fireEvent.change(model, { target: { value: "unit" } });
    const ruleSelect = (await screen.findByTestId("time-analysis-rule-select")) as HTMLSelectElement;
    expect(ruleSelect).toBeInTheDocument();
    expect(ruleSelect.options).toHaveLength(21);
    expect(Array.from(ruleSelect.options).map((o) => o.value)).toEqual([
      "MEDIA", "MAXIMO", "MIN", "OOC",
      "count", "total", "standardDeviation",
      "cp", "cpk", "pc", "ooc",
      "meanError", "minimumError", "maximumError",
      "meanAbsoluteError", "meanSquaredError", "rootMeanSquaredError",
      "standardDeviationError", "cpkError", "oocMaeMaximum", "oocMaeMean",
    ]);
  });

  it("shows accessible metric validation in Base Unidade when configuration is incomplete", async () => {
    const tag = { ...piTagFixture, validation_status: "VALID" as const };
    apiMock.listPiTags.mockResolvedValue(paginated([tag]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    renderAt("/analises/visualizacao");
    const model = (await screen.findByTestId("analysis-model")) as HTMLSelectElement;
    fireEvent.change(model, { target: { value: "unit" } });
    const equipment = await screen.findByTestId("equipment-select");
    fireEvent.change(equipment, { target: { value: "1" } });
    const list = await screen.findByTestId("tag-multi-select");
    fireEvent.click(within(list).getByTestId("tag-option-1"));

    const ruleSelect = screen.getByTestId("time-analysis-rule-select");
    fireEvent.change(ruleSelect, { target: { value: "cp" } });

    expect(screen.getByTestId("metric-validation")).toHaveAttribute("role", "alert");
    expect(screen.getByTestId("metric-validation")).toHaveTextContent("Informe LIE e LSE");
  });

  it("temporarily hides comparison and axis-choice controls", async () => {
    const tag = { ...piTagFixture, validation_status: "VALID" as const };
    apiMock.listPiTags.mockResolvedValue(paginated([tag]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesCompare.mockResolvedValue({
      comparison_enabled: true,
      comparison_type: "periods",
      contexts: [
        { context_id: "A", context_label: "Contexto A", start_time: TIME_SERIES.start_time, end_time: TIME_SERIES.end_time, time_series: { ...TIME_SERIES, series: [{ ...TIME_SERIES.series[0], context_id: "A", comparison_type: "periods", series_instance_id: "A-1" }] }, complete: true },
        { context_id: "B", context_label: "Contexto B", start_time: "2026-06-15T00:00:00Z", end_time: "2026-06-15T01:00:00Z", time_series: { ...TIME_SERIES, start_time: "2026-06-15T00:00:00Z", end_time: "2026-06-15T01:00:00Z", series: [{ ...TIME_SERIES.series[0], context_id: "B", comparison_type: "periods", series_instance_id: "B-1" }] }, complete: true },
      ],
      metadata: { comparison_enabled: true, comparison_type: "periods", context_count: 2, series_instance_count: 2, points_received_by_context: { A: 2, B: 2 }, points_returned_by_context: { A: 2, B: 2 }, duration_ms_by_context: { A: 1, B: 1 }, strategy_by_context: {}, cache_hit_by_context: {}, duration_ms: 2, complete: true, partial: false, query_id: "cmp-ui" },
    });
    renderAt("/analises/visualizacao");

    await screen.findByTestId("equipment-select");
    expect(screen.getByTestId("temporarily-hidden-comparison")).toHaveAttribute("hidden");
    expect(screen.getByTestId("temporarily-hidden-axis-configuration")).toHaveAttribute("hidden");
    expect(screen.getByTestId("comparison-panel")).toBeInTheDocument();
    expect(screen.getByTestId("series-configuration")).toBeInTheDocument();
    expect(apiMock.timeSeriesCompare).not.toHaveBeenCalled();
    expect(apiMock.timeSeriesQuery).not.toHaveBeenCalled();

    await submitFirstAvailableTag();
    await waitFor(() => expect(apiMock.timeSeriesQuery).toHaveBeenCalledTimes(1));
    expect(apiMock.timeSeriesCompare).not.toHaveBeenCalled();
  });

  it("applies and resets visual limits, ranges and colors without another API call", async () => {
    apiMock.listPiTags.mockResolvedValue(paginated([{ ...piTagFixture, validation_status: "VALID" as const }]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockResolvedValue(TIME_SERIES);
    renderAt("/analises/visualizacao");
    await submitFirstAvailableTag();
    await screen.findByTestId("numeric-chart");
    expect(apiMock.timeSeriesQuery).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("visual-rules-enabled"));
    fireEvent.change(screen.getByTestId("visual-series"), { target: { value: "tag:1" } });
    fireEvent.click(screen.getByTestId("add-fixed-limit"));
    expect(screen.getByTestId("visual-limit")).toBeInTheDocument();

    fireEvent.change(screen.getByTestId("line-axis-1"), { target: { value: "secondary" } });
    fireEvent.change(screen.getByTestId("visualization-select"), { target: { value: "histogram" } });
    fireEvent.change(screen.getByTestId("visualization-select"), { target: { value: "line" } });
    fireEvent.click(screen.getByRole("button", { name: "Restaurar esta série" }));
    expect(screen.queryByTestId("visual-limit")).not.toBeInTheDocument();
    expect(screen.getByTestId("query-summary")).toBeInTheDocument();
    expect(screen.getByTestId("download-csv")).not.toBeDisabled();
    expect(apiMock.timeSeriesQuery).toHaveBeenCalledTimes(1);
    expect(apiMock.timeSeriesCompare).not.toHaveBeenCalled();
  });

  it("exposes time analysis rules (MEDIA, MAXIMO, MIN, OOC) for Base Unidade and switches without querying again", async () => {
    apiMock.listPiTags.mockResolvedValue(paginated([{ ...piTagFixture, validation_status: "VALID" as const }]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockResolvedValue(TIME_SERIES);
    renderAt("/analises/visualizacao");

    const model = (await screen.findByTestId("analysis-model")) as HTMLSelectElement;
    fireEvent.change(model, { target: { value: "unit" } });
    const ruleSelect = (await screen.findByTestId("time-analysis-rule-select")) as HTMLSelectElement;
    expect(ruleSelect).toBeInTheDocument();
    expect(ruleSelect.value).toBe("MEDIA");

    const optionValues = Array.from(ruleSelect.options).map((opt) => opt.value);
    expect(optionValues).toContain("MEDIA");
    expect(optionValues).toContain("MAXIMO");
    expect(optionValues).toContain("MIN");
    expect(optionValues).toContain("OOC");
    expect(optionValues).toHaveLength(21);

    // Alterar para MAXIMO sem disparar nova consulta
    fireEvent.change(ruleSelect, { target: { value: "MAXIMO" } });
    expect(ruleSelect.value).toBe("MAXIMO");
    expect(apiMock.timeSeriesQuery).not.toHaveBeenCalled();

    // Selecionar OOC não exibe mais a mensagem de indisponibilidade
    fireEvent.change(ruleSelect, { target: { value: "OOC" } });
    expect(ruleSelect.value).toBe("OOC");
    expect(screen.queryByText(/Por enquanto a regra OOC não está disponível/i)).toBeNull();
  });

  it("selecionar Base Cíclica oculta regra de análise e permite consultar sem agregação ou limites automáticos", async () => {
    apiMock.listPiTags.mockResolvedValue(paginated([{ ...piTagFixture, validation_status: "VALID" as const }]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockResolvedValue(TIME_SERIES);
    renderAt("/analises/visualizacao");

    const modelSelect = (await screen.findByTestId("analysis-model")) as HTMLSelectElement;
    expect(modelSelect.value).toBe("cyclic");
    expect(screen.queryByTestId("time-analysis-rule-select")).toBeNull();

    // Alterna para Base Unidade e retorna à Base Cíclica.
    fireEvent.change(modelSelect, { target: { value: "unit" } });
    expect(screen.getByTestId("time-analysis-rule-select")).toBeInTheDocument();
    fireEvent.change(modelSelect, { target: { value: "cyclic" } });
    expect(modelSelect.value).toBe("cyclic");
    expect(screen.queryByTestId("time-analysis-rule-select")).toBeNull();

    await submitFirstAvailableTag();
    await waitFor(() => expect(apiMock.timeSeriesQuery).toHaveBeenCalledTimes(1));
    const queryCall = apiMock.timeSeriesQuery.mock.calls[0][0];
    expect(queryCall.tag_ids).toEqual([1]);
    expect(queryCall.mode).toBe("recorded");

    // Limites não são ativados automaticamente
    expect(screen.queryByTestId("visual-limit")).not.toBeInTheDocument();

    expect(screen.queryByTestId("mode-interpolated")).toBeNull();
  });

  it("trocar de modelo cancela requisição pendente e descarta respostas obsoletas", async () => {
    let resolveQuery: ((val: TimeSeries) => void) | null = null;
    apiMock.listPiTags.mockResolvedValue(paginated([{ ...piTagFixture, validation_status: "VALID" as const }]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockImplementation(
      () =>
        new Promise<TimeSeries>((resolve) => {
          resolveQuery = resolve;
        }),
    );
    renderAt("/analises/visualizacao");
    await submitFirstAvailableTag();
    expect(apiMock.timeSeriesQuery).toHaveBeenCalledTimes(1);

    // Alterna modelo para cyclic antes da resposta
    const modelSelect = (await screen.findByTestId("analysis-model")) as HTMLSelectElement;
    fireEvent.change(modelSelect, { target: { value: "cyclic" } });
    expect(modelSelect.value).toBe("cyclic");

    // Resolve a consulta anterior após a troca
    if (resolveQuery) {
      (resolveQuery as (val: TimeSeries) => void)(TIME_SERIES);
    }

    // A resposta obsoleta foi descartada: resumo de consulta não é exibido como se fosse do novo modelo
    await waitFor(() => {
      expect(screen.queryByTestId("query-summary")).toBeNull();
    });
  });

  it("em 'Todas as seções', a consulta não envia analysis_filters ao backend (evitando erro 422)", async () => {
    apiMock.listPiTags.mockResolvedValue(paginated([{ ...piTagFixture, validation_status: "VALID" as const }]));
    apiMock.piHealth.mockResolvedValue(connectedHealthFixture);
    apiMock.timeSeriesQuery.mockResolvedValue(TIME_SERIES);

    renderAt("/analises/visualizacao");

    // Seleciona equipamento 1, mantendo seção em "Todas" (vazio)
    const equipment = await screen.findByTestId("equipment-select");
    fireEvent.change(equipment, { target: { value: "1" } });

    // Submete consulta
    await submitFirstAvailableTag();

    await waitFor(() => expect(apiMock.timeSeriesQuery).toHaveBeenCalled());
    const lastCallParams = apiMock.timeSeriesQuery.mock.calls[apiMock.timeSeriesQuery.mock.calls.length - 1][0];
    expect(lastCallParams.section_id).toBeUndefined();
    expect(lastCallParams.analysis_filters).toBeUndefined();
  });
});
