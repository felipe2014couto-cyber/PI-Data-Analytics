export interface DashboardItem {
  id: string;
  name: string;
  parentId: string | null;
  equipmentId?: number;
  kind?: "folder" | "rb3-process";
}

export function migrateRb3Menu(items: DashboardItem[]): DashboardItem[] {
  let result = items;
  const ids = new Set(items.map(item => item.id));
  for (const item of items) {
    if (item.kind || item.name.trim().toUpperCase() !== "RB3") continue;
    const existingDisplay = result.find(child => child.parentId === item.id
      && child.name.trim().toLowerCase() === "processo conforme");
    if (existingDisplay) {
      result = result.map(entry => entry.id === item.id
        ? { id: entry.id, name: entry.name, parentId: entry.parentId, kind: "folder" }
        : entry.id === existingDisplay.id
          ? { ...entry, kind: "rb3-process", equipmentId: entry.equipmentId ?? item.equipmentId }
          : entry);
      continue;
    }

    // Keep the old display ID so its existing link and saved layout still work.
    let parentId = `${item.id}-grupo`;
    while (ids.has(parentId)) parentId += "-grupo";
    ids.add(parentId);
    const folder: DashboardItem = { id: parentId, name: item.name, parentId: item.parentId, kind: "folder" };
    result = result.flatMap(entry => {
      if (entry.id === item.id) {
        return [folder, { ...entry, name: "Processo Conforme", parentId, kind: "rb3-process" }];
      }
      return [entry.parentId === item.id ? { ...entry, parentId } : entry];
    });
  }
  return result;
}
