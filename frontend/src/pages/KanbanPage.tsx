import { useState } from "react";
import { Button, Form } from "react-bootstrap";
import { useAuth } from "../auth/AuthContext";
import { PageHeader } from "../components/PageHeader";

const columns = ["A fazer", "Em andamento", "Concluído"] as const;
type Task = { id: string; title: string; status: typeof columns[number] };

export function KanbanPage() {
  const { user } = useAuth();
  const key = `pi-kanban:${user?.id}`;
  const [tasks, setTasks] = useState<Task[]>(() => {
    try { return JSON.parse(localStorage.getItem(key) ?? "[]"); }
    catch { return []; }
  });
  const [title, setTitle] = useState("");
  const [error, setError] = useState("");

  function save(next: Task[]) {
    try {
      localStorage.setItem(key, JSON.stringify(next));
      setTasks(next);
      setError("");
      return true;
    } catch {
      setError("Não foi possível salvar o quadro neste navegador.");
      return false;
    }
  }

  return <>
    <PageHeader title="Kanban" />
    <Form className="d-flex gap-2 mb-3" onSubmit={event => {
      event.preventDefault();
      if (title.trim() && save([...tasks, { id: Array.from(crypto.getRandomValues(new Uint32Array(4)), part => part.toString(16).padStart(8, "0")).join(""), title: title.trim(), status: columns[0] }])) {
        setTitle("");
      }
    }}>
      <Form.Control aria-label="Título da tarefa" placeholder="Título da tarefa" value={title}
        onChange={event => setTitle(event.target.value)} maxLength={200} required />
      <Button type="submit" className="text-nowrap" disabled={!title.trim()}>Adicionar tarefa</Button>
    </Form>
    {error && <p role="alert" className="text-danger">{error}</p>}
    <div className="row g-3">
      {columns.map(status => <section key={status} className="col-md-4">
        <div className="card piad-card p-3 h-100">
          <h2 className="h6">{status}</h2>
          {tasks.filter(task => task.status === status).map(task => <div key={task.id} className="border rounded p-2 mt-2">
            <p className="mb-2 text-break">{task.title}</p>
            <div className="d-flex gap-2">
              <Form.Select size="sm" aria-label={`Status de ${task.title}`} value={task.status} onChange={event => {
                const next = columns.find(column => column === event.target.value);
                if (next) save(tasks.map(item => item.id === task.id ? { ...item, status: next } : item));
              }}>
                {columns.map(column => <option key={column}>{column}</option>)}
              </Form.Select>
              <Button size="sm" variant="outline-danger" aria-label={`Remover ${task.title}`}
                onClick={() => save(tasks.filter(item => item.id !== task.id))}><i className="bi bi-trash" /></Button>
            </div>
          </div>)}
        </div>
      </section>)}
    </div>
  </>;
}
