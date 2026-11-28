import { navigationGroup, stack } from "@barynt/plugin-sdk/ui";
import type { PullRequestFile } from "./github";

interface Folder {
  name: string;
  path: string;
  count: number;
  folders: Map<string, Folder>;
  files: PullRequestFile[];
}

function folder(name = "", path = ""): Folder {
  return { name, path, count: 0, folders: new Map(), files: [] };
}

export function commonDirectory(files: PullRequestFile[]): string {
  if (files.length < 2) return "";
  const [first, ...others] = files.map((file) =>
    file.filename.split("/").slice(0, -1),
  );
  let length = first.length;
  for (const path of others) {
    length = Math.min(length, path.length);
    let shared = 0;
    while (shared < length && path[shared] === first[shared]) shared++;
    length = shared;
  }
  return length ? `${first.slice(0, length).join("/")}/` : "";
}

export function comparePaths(left: string, right: string): number {
  const a = left.split("/");
  const b = right.split("/");
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const folderOrder = Number(i + 1 < b.length) - Number(i + 1 < a.length);
    if (folderOrder) return folderOrder;
    const difference = a[i].localeCompare(b[i]);
    if (difference) return difference;
  }
  return left.localeCompare(right);
}

export function fileExtension(path: string): string {
  return /[^/]+(\.[^/.]+)$/.exec(path)?.[1].toLowerCase() ?? "";
}

export function reviewFileTree(
  files: PullRequestFile[],
  prefix: string,
  renderFile: (file: PullRequestFile) => HTMLElement,
  open: (path: string) => boolean,
  onToggle: (path: string, open: boolean) => void,
): HTMLElement[] {
  const root = folder("", prefix);
  for (const file of files) {
    const parts = file.filename.slice(prefix.length).split("/").slice(0, -1);
    let current = root;
    for (const name of parts) {
      let next = current.folders.get(name);
      if (!next) {
        next = folder(name, `${current.path}${name}/`);
        current.folders.set(name, next);
      }
      next.count++;
      current = next;
    }
    current.files.push(file);
  }
  const render = (node: Folder): HTMLElement[] => [
    ...Array.from(node.folders.values(), (entry) => {
      let child = entry;
      let label = child.name;
      while (!child.files.length && child.folders.size === 1) {
        const [next] = child.folders.values();
        child = next;
        label += `/${child.name}`;
      }
      const group = navigationGroup({
        label,
        count: child.count,
        icon: "folder",
        open: open(child.path),
        onToggle: (value) => onToggle(child.path, value),
        content: stack(...render(child)),
      });
      group.dataset.group = child.path;
      return group;
    }),
    ...node.files.map(renderFile),
  ];
  return render(root);
}
