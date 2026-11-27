import { memo, useCallback, useLayoutEffect, useRef, useState } from "react";
import { ListGroup, Badge } from "react-bootstrap";

import { StatusBadge } from "./StatusBadge";
import type { PiTag, PiTagValidationStatus } from "../types";

export interface TagOption {
  id: number;
  displayName: string;
  tagName: string;
  equipmentCode: string;
  sectionId: number | null;
  sectionCode: string;
  variableTypeCode: string;
  unit: string | null;
  validationStatus: PiTagValidationStatus;
  active: boolean;
  dataType?: "NUMERIC" | "NON_NUMERIC";
}

interface TagMultiSelectProps {
  options: TagOption[];
  selectedIds: number[];
  onChange: (ids: number[]) => void;
  disabled?: boolean;
  emptyMessage?: string;
  testId?: string;
  isInvalid?: boolean;
  errorMessage?: string | null;
  inputRef?: React.Ref<HTMLDivElement>;
}

export function buildTagOption(
  tag: PiTag,
  equipment: { code: string } | undefined,
  section: { code: string } | undefined,
  variableType: { code: string; default_unit?: string | null } | undefined,
): TagOption {
  return {
    id: tag.id,
    displayName: tag.display_name,
    tagName: tag.pi_tag_name,
    equipmentCode: equipment?.code ?? `EQ-${tag.equipment_id}`,
    sectionId: tag.section_id,
    sectionCode: section?.code ?? (tag.section_id === null ? "EQUIPAMENTO" : `SEC-${tag.section_id}`),
    variableTypeCode: variableType?.code ?? `VT-${tag.variable_type_id}`,
    unit: tag.engineering_unit?.trim() || variableType?.default_unit?.trim() || null,
    validationStatus: tag.validation_status,
    active: tag.active,
    dataType: tag.data_type,
  };
}

function isSelectable(option: TagOption): boolean {
  if (!option.active) return false;
  if (option.validationStatus !== "VALID" && option.validationStatus !== "PENDING") return false;
  return true;
}

interface TagSelectionRowProps {
  option: TagOption;
  checked: boolean;
  disabled: boolean;
  onToggle: (id: number, checked: boolean) => void;
}

const TagSelectionRow = memo(function TagSelectionRow({ option, checked, disabled, onToggle }: TagSelectionRowProps) {
  const selectable = isSelectable(option);
  const unavailable = !selectable || disabled;
  return (
    <ListGroup.Item
      as="label"
      action
      disabled={unavailable}
      data-testid={`tag-option-${option.id}`}
      data-selectable={selectable}
      data-selected={checked}
      className={`d-flex gap-2${checked ? " tag-multi-select-item-selected" : ""}`}
    >
      <input
        type="checkbox"
        className="form-check-input flex-shrink-0"
        id={`tag-option-${option.id}-check`}
        checked={checked}
        disabled={unavailable}
        onChange={event => onToggle(option.id, event.currentTarget.checked)}
      />
      <span className="d-flex flex-column">
        <span className="d-flex align-items-center gap-2">
          <span className="fw-semibold">{option.displayName}</span>
          <StatusBadge status={option.validationStatus} />
          {option.dataType === "NON_NUMERIC" && <Badge bg="info">STRING</Badge>}
          {!option.active && <Badge bg="secondary">Inativo</Badge>}
        </span>
        <span className="text-muted small">
          {option.tagName} | {option.equipmentCode} / {option.sectionCode} / {option.variableTypeCode}
          {option.unit ? ` | ${option.unit}` : ""}
        </span>
      </span>
    </ListGroup.Item>
  );
});

export function TagMultiSelect({
  options,
  selectedIds,
  onChange,
  disabled,
  emptyMessage = "Nenhuma tag disponivel para os filtros selecionados.",
  testId = "tag-multi-select",
  isInvalid = false,
  errorMessage = null,
  inputRef,
}: TagMultiSelectProps) {
  const [visibleIds, setVisibleIds] = useState(selectedIds);
  const latestIds = useRef(selectedIds);
  const notifyChange = useRef(onChange);

  useLayoutEffect(() => {
    notifyChange.current = onChange;
  }, [onChange]);

  useLayoutEffect(() => {
    latestIds.current = selectedIds;
    setVisibleIds(selectedIds);
  }, [selectedIds]);

  const selected = new Set(visibleIds);
  const toggle = useCallback((id: number, checked: boolean) => {
    const ids = new Set(latestIds.current);
    if (checked) ids.add(id);
    else ids.delete(id);
    const next = Array.from(ids);
    latestIds.current = next;
    setVisibleIds(next);
    notifyChange.current(next);
  }, []);

  return (
    <div
      ref={inputRef}
      tabIndex={isInvalid ? -1 : undefined}
      data-testid={testId}
      className={isInvalid ? "border border-danger rounded p-1" : undefined}
      aria-invalid={isInvalid}
      aria-describedby={isInvalid && errorMessage ? "tag-selection-error" : undefined}
    >
      {options.length === 0 ? (
        <div className="text-muted small py-3 text-center">{emptyMessage}</div>
      ) : (
        <ListGroup
          className={`tag-multi-select-list ${isInvalid ? "is-invalid" : ""}`}
          style={{ maxHeight: 260, overflowY: "auto" }}
          role="group"
          aria-label="Seleção de tags"
        >
          {options.map(option => (
            <TagSelectionRow key={option.id} option={option} checked={selected.has(option.id)}
              disabled={Boolean(disabled)} onToggle={toggle} />
          ))}
        </ListGroup>
      )}
      {isInvalid && errorMessage ? (
        <div id="tag-selection-error" className="text-danger small mt-1" role="alert" data-testid="tag-selection-error">
          {errorMessage}
        </div>
      ) : null}
    </div>
  );
}
