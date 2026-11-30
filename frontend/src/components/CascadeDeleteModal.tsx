import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, Button, Form, Modal, Spinner } from "react-bootstrap";

import type { DeleteDependencyItem } from "../types";
import { ErrorAlert } from "./ErrorAlert";

export interface CascadeDependencyGroup {
  key: string;
  label: string;
  items: DeleteDependencyItem[];
}

interface CascadeDeleteModalProps {
  show: boolean;
  title: string;
  targetLabel: string;
  groups: CascadeDependencyGroup[];
  note?: string;
  loading?: boolean;
  busy?: boolean;
  error?: unknown;
  onClearError?: () => void;
  onConfirm: (cascade: boolean) => void;
  onCancel: () => void;
}

export function CascadeDeleteModal({
  show,
  title,
  targetLabel,
  groups,
  note,
  loading = false,
  busy = false,
  error,
  onClearError,
  onConfirm,
  onCancel,
}: CascadeDeleteModalProps) {
  const nonEmptyGroups = useMemo(
    () => groups.filter((group) => group.items.length > 0),
    [groups],
  );
  const allKeys = useMemo(
    () => nonEmptyGroups.flatMap((group) => group.items.map((item) => `${group.key}:${item.id}`)),
    [nonEmptyGroups],
  );
  const [checkedKeys, setCheckedKeys] = useState<Set<string>>(() => new Set());
  const selectAllRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setCheckedKeys(new Set());
  }, [show, targetLabel, allKeys]);

  const totalItems = allKeys.length;
  const checkedCount = checkedKeys.size;
  const allChecked = totalItems > 0 && checkedCount === totalItems;
  const someChecked = checkedCount > 0 && checkedCount < totalItems;

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = someChecked;
    }
  }, [someChecked]);

  const toggleAll = (checked: boolean) => {
    setCheckedKeys(checked ? new Set(allKeys) : new Set());
  };

  const toggleGroup = (group: CascadeDependencyGroup, checked: boolean) => {
    setCheckedKeys((prev) => {
      const next = new Set(prev);
      for (const item of group.items) {
        const key = `${group.key}:${item.id}`;
        if (checked) next.add(key);
        else next.delete(key);
      }
      return next;
    });
  };

  const toggleItem = (key: string, checked: boolean) => {
    setCheckedKeys((prev) => {
      const next = new Set(prev);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const canConfirm = !loading && !busy && (totalItems === 0 || allChecked);

  return (
    <Modal show={show} onHide={onCancel} centered size={totalItems > 0 ? "lg" : undefined}>
      <Modal.Header closeButton>
        <Modal.Title>{title}</Modal.Title>
      </Modal.Header>
      <Modal.Body>
        <ErrorAlert error={error} onClose={onClearError} />
        <p className="mb-2">
          Tem certeza que deseja excluir <strong>{targetLabel}</strong>? Esta ação não poderá ser desfeita.
        </p>

        {loading ? (
          <div className="d-flex align-items-center gap-2 text-muted py-2">
            <Spinner animation="border" size="sm" />
            <span>Verificando vínculos...</span>
          </div>
        ) : totalItems > 0 ? (
          <>
            <Alert variant="warning" className="py-2 mb-3">
              <div>
                Existem <strong>{totalItems}</strong> {totalItems === 1 ? "item vinculado" : "itens vinculados"} que também serão excluídos:
              </div>
              {note && <div className="small mt-1">{note}</div>}
            </Alert>

            <div className="border rounded p-2 mb-2 bg-light">
              <Form.Check
                ref={selectAllRef}
                type="checkbox"
                id="cascade-select-all"
                label={<strong>Marcar tudo ({checkedCount}/{totalItems})</strong>}
                checked={allChecked}
                disabled={busy}
                onChange={(event) => toggleAll(event.target.checked)}
              />
            </div>

            <div style={{ maxHeight: 280, overflowY: "auto" }} className="border rounded p-2">
              {nonEmptyGroups.map((group) => {
                const groupKeys = group.items.map((item) => `${group.key}:${item.id}`);
                const groupCheckedCount = groupKeys.filter((key) => checkedKeys.has(key)).length;
                const groupAllChecked = groupCheckedCount === groupKeys.length;
                return (
                  <div key={group.key} className="mb-3 last-child-mb-0">
                    <Form.Check
                      type="checkbox"
                      id={`cascade-group-${group.key}`}
                      className="mb-1"
                      label={
                        <strong>
                          {group.label} ({groupCheckedCount}/{group.items.length})
                        </strong>
                      }
                      checked={groupAllChecked}
                      disabled={busy}
                      onChange={(event) => toggleGroup(group, event.target.checked)}
                    />
                    <div className="ms-4">
                      {group.items.map((item) => {
                        const key = `${group.key}:${item.id}`;
                        const label =
                          item.code && item.name && item.code !== item.name
                            ? `${item.code} — ${item.name}`
                            : item.name || item.code;
                        return (
                          <Form.Check
                            key={key}
                            type="checkbox"
                            id={`cascade-item-${group.key}-${item.id}`}
                            label={label}
                            checked={checkedKeys.has(key)}
                            disabled={busy}
                            onChange={(event) => toggleItem(key, event.target.checked)}
                          />
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>

            {!allChecked && (
              <div className="small text-muted mt-2">
                Marque todos os itens vinculados (ou clique em &quot;Marcar tudo&quot;) para habilitar a exclusão.
              </div>
            )}
          </>
        ) : null}
      </Modal.Body>
      <Modal.Footer>
        <Button variant="outline-secondary" onClick={onCancel} disabled={busy}>
          Cancelar
        </Button>
        <Button variant="danger" onClick={() => onConfirm(totalItems > 0)} disabled={!canConfirm}>
          {busy ? "Excluindo..." : totalItems > 0 ? "Excluir tudo" : "Excluir"}
        </Button>
      </Modal.Footer>
    </Modal>
  );
}
