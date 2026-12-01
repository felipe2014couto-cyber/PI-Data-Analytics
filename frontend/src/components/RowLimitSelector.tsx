import { useEffect, useState } from "react";
import { Form } from "react-bootstrap";

export const ROW_LIMIT_PRESETS = [100, 500, 1000, 5000] as const;
export const MAX_ROW_LIMIT = 5000;

interface RowLimitSelectorProps {
  id: string;
  label: string;
  value: number | null;
  onChange: (nextValue: number | null) => void;
  disabled?: boolean;
  customAriaLabel: string;
  helperText?: string;
}

function isPreset(val: number | null): val is (typeof ROW_LIMIT_PRESETS)[number] {
  return val !== null && (ROW_LIMIT_PRESETS as readonly number[]).includes(val);
}

export function RowLimitSelector({
  id,
  label,
  value,
  onChange,
  disabled = false,
  customAriaLabel,
  helperText = "Máximo: 5.000 linhas",
}: RowLimitSelectorProps) {
  const [mode, setMode] = useState<"preset" | "custom">(() =>
    value === null || isPreset(value) ? "preset" : "custom",
  );
  const [customText, setCustomText] = useState<string>(() =>
    value !== null ? String(value) : "500",
  );

  useEffect(() => {
    if (value === null) return;
    if (mode === "preset" && !isPreset(value)) {
      setMode("custom");
      setCustomText(String(value));
    } else if (isPreset(value) && mode === "custom" && customText !== String(value)) {
      // Preserve custom editing mode unless parent explicitly switched to a different value.
      const parsed = Number(customText);
      if (parsed !== value) {
        setMode("preset");
        setCustomText(String(value));
      }
    }
  }, [value, mode, customText]);

  const parsedCustom = /^\d+$/.test(customText.trim()) ? Number(customText.trim()) : Number.NaN;
  const customValid =
    Number.isInteger(parsedCustom) && parsedCustom >= 1 && parsedCustom <= MAX_ROW_LIMIT;

  const handleSelectChange = (selected: string) => {
    if (selected === "custom") {
      setMode("custom");
      const seed = value !== null ? String(value) : "500";
      setCustomText(seed);
      const parsed = Number(seed);
      onChange(Number.isInteger(parsed) && parsed >= 1 && parsed <= MAX_ROW_LIMIT ? parsed : null);
      return;
    }
    setMode("preset");
    const next = Number(selected);
    setCustomText(selected);
    onChange(next);
  };

  const handleCustomChange = (raw: string) => {
    setCustomText(raw);
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) {
      onChange(null);
      return;
    }
    const num = Number(trimmed);
    if (num >= 1 && num <= MAX_ROW_LIMIT) {
      onChange(num);
    } else {
      onChange(null);
    }
  };

  return (
    <Form.Group controlId={id}>
      <Form.Label>{label}</Form.Label>
      <Form.Select
        value={mode === "custom" ? "custom" : String(value ?? 500)}
        disabled={disabled}
        onChange={(e) => handleSelectChange(e.target.value)}
      >
        {ROW_LIMIT_PRESETS.map((opt) => (
          <option key={opt} value={String(opt)}>
            {opt.toLocaleString("pt-BR")} linhas
          </option>
        ))}
        <option value="custom">Personalizado (digitar)</option>
      </Form.Select>

      {mode === "custom" ? (
        <Form.Control
          type="number"
          min={1}
          max={MAX_ROW_LIMIT}
          step={1}
          required
          disabled={disabled}
          aria-label={customAriaLabel}
          placeholder="Digite de 1 a 5.000"
          className="mt-2"
          isInvalid={!customValid}
          value={customText}
          onChange={(e) => handleCustomChange(e.target.value)}
        />
      ) : null}

      {mode === "custom" && !customValid ? (
        <Form.Text className="text-danger">Informe um número inteiro entre 1 e 5.000.</Form.Text>
      ) : (
        <Form.Text>{helperText}</Form.Text>
      )}
    </Form.Group>
  );
}
