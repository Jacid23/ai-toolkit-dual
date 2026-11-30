'use client';

// DUAL BUILD: datasets in folders of any depth. Left, the group tree (folders holding only folders);
// right, the datasets of the open group and everything under it, with a search. New datasets and
// groups go in the open group; Move puts a dataset (or a group, with its datasets) in another group
// and points the jobs that use it at the new place.
import { ReactNode, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import classNames from 'classnames';
import { Button } from '@headlessui/react';
import { FaRegTrashAlt } from 'react-icons/fa';
import { ChevronDown, ChevronRight, Folder, FolderInput, FolderPlus, Search, X } from 'lucide-react';
import { openConfirm } from '@/components/ConfirmModal';
import { TopBar, MainContent } from '@/components/layout';
import { Modal } from '@/components/Modal';
import { SelectInput } from '@/components/formInputs';
import { apiClient } from '@/utils/api';
import { datasetHref } from '@/utils/datasets';
import { useRouter } from 'next/navigation';
import SideBySideModal from '@/components/SideBySideModal';

type Tree = { datasets: { path: string; images: number }[]; groups: string[] };
type Node = { path: string; label: string; count: number; children: Node[] };

const ROOT_LABEL = 'Datasets folder';
const parentOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const nameOf = (p: string) => p.split('/').pop() || p;
const inGroup = (p: string, group: string | null) =>
  group === null || parentOf(p) === group || p.startsWith(group + '/');

const PREFS_KEY = 'aitk.datasets.v1';
const loadPrefs = (): { group: string | null; collapsed: string[] } => {
  try {
    return { group: null, collapsed: [], ...JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') };
  } catch {
    return { group: null, collapsed: [] };
  }
};

export default function Datasets() {
  const router = useRouter();
  const [tree, setTree] = useState<Tree>({ datasets: [], groups: [] });
  const [status, setStatus] = useState<'loading' | 'success' | 'error'>('loading');
  const [group, setGroupState] = useState<string | null>(null);
  const [collapsed, setCollapsedState] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const [isSideBySideOpen, setIsSideBySideOpen] = useState(false);
  const [moving, setMoving] = useState<{ path: string; kind: 'dataset' | 'group'; to: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = () =>
    apiClient
      .get('/api/datasets/list?tree=1')
      .then(r => {
        setTree(r.data);
        setStatus('success');
      })
      .catch(() => setStatus('error'));

  useEffect(() => {
    const p = loadPrefs();
    setGroupState(p.group);
    setCollapsedState(p.collapsed);
    refresh();
  }, []);
  const save = (next: { group?: string | null; collapsed?: string[] }) => {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify({ group, collapsed, ...next }));
    } catch {}
  };
  const setGroup = (g: string | null) => {
    setGroupState(g);
    save({ group: g });
  };
  const toggle = (p: string) => {
    const next = collapsed.includes(p) ? collapsed.filter(x => x !== p) : [...collapsed, p];
    setCollapsedState(next);
    save({ collapsed: next });
  };

  // a group that vanished (moved / deleted elsewhere) falls back to all datasets
  useEffect(() => {
    if (status === 'success' && group !== null && group !== '' && !tree.groups.includes(group)) setGroup(null);
  }, [status, tree.groups]);

  const nodes = useMemo(() => {
    const root: Node = { path: '', label: '', count: 0, children: [] };
    const byPath = new Map<string, Node>([['', root]]);
    const ensure = (p: string): Node => {
      if (byPath.has(p)) return byPath.get(p)!;
      const node: Node = { path: p, label: nameOf(p), count: 0, children: [] };
      byPath.set(p, node);
      ensure(parentOf(p)).children.push(node);
      return node;
    };
    tree.groups.forEach(ensure);
    for (const d of tree.datasets) {
      let g = parentOf(d.path);
      ensure(g);
      while (true) {
        byPath.get(g)!.count += 1;
        if (!g) break;
        g = parentOf(g);
      }
    }
    const sort = (n: Node) => {
      n.children.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
      n.children.forEach(sort);
    };
    sort(root);
    return root;
  }, [tree]);

  const shown = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return tree.datasets.filter(d => inGroup(d.path, group) && words.every(w => d.path.toLowerCase().includes(w)));
  }, [tree.datasets, group, query]);

  const run = async (fn: () => Promise<any>) => {
    setError(null);
    try {
      await fn();
    } catch (e: any) {
      setError(e?.response?.data?.error || String(e?.message ?? e));
    }
    refresh();
  };

  const here = group ?? '';
  const newDataset = () =>
    openConfirm({
      title: 'New Dataset',
      message: `A new dataset folder in ${here ? here.split('/').join(' › ') : 'the Datasets folder'}.`,
      type: 'info',
      confirmText: 'Create',
      inputTitle: 'Dataset Name',
      onConfirm: async (name?: string) => {
        if (!name) return;
        const data = await apiClient.post('/api/datasets/create', { name, group: here }).then(r => r.data);
        if (data?.name) router.push(datasetHref(data.name));
        else refresh();
      },
    });
  const newGroup = () =>
    openConfirm({
      title: 'New Group',
      message: `A folder to hold datasets, in ${here ? here.split('/').join(' › ') : 'the Datasets folder'}.`,
      type: 'info',
      confirmText: 'Create',
      inputTitle: 'Group Name',
      onConfirm: (name?: string) =>
        name
          ? run(async () => {
              const r = await apiClient.post('/api/datasets/create', { name, group: here, kind: 'group' });
              if (r.data?.name) setGroup(r.data.name);
            })
          : undefined,
    });
  const remove = (path: string, kind: 'dataset' | 'group') =>
    openConfirm({
      title: kind === 'group' ? 'Delete Group' : 'Delete Dataset',
      message:
        kind === 'group'
          ? `Delete the empty group "${path}"?`
          : `Are you sure you want to delete the dataset "${path}"? This action cannot be undone.`,
      type: 'warning',
      confirmText: 'Delete',
      onConfirm: () => run(() => apiClient.post('/api/datasets/delete', { name: path, kind })),
    });
  const doMove = () => {
    if (!moving) return;
    const m = moving;
    setMoving(null);
    run(async () => {
      const r = await apiClient.post('/api/datasets/move', { path: m.path, group: m.to });
      if (m.kind === 'group' && (group === m.path || group?.startsWith(m.path + '/'))) setGroup(r.data?.path ?? null);
    });
  };

  // the groups a dataset / group can move to (never into itself)
  const groupOptions = (exclude?: string) =>
    [{ value: '', label: ROOT_LABEL }].concat(
      tree.groups
        .filter(g => !exclude || (g !== exclude && !g.startsWith(exclude + '/')))
        .map(g => ({ value: g, label: g.split('/').join(' › ') })),
    );

  const treeRows = (list: Node[], depth: number): ReactNode =>
    list.map(n => {
      const isCollapsed = collapsed.includes(n.path);
      return (
        <div key={n.path}>
          <div
            className={classNames(
              'group flex items-center gap-1 rounded px-1 py-0.5 cursor-pointer text-sm',
              group === n.path ? 'bg-blue-900/50 text-white' : 'text-gray-300 hover:bg-gray-800',
            )}
            style={{ paddingLeft: depth * 12 + 4 }}
            onClick={() => setGroup(n.path)}
          >
            {n.children.length ? (
              <button
                type="button"
                className="text-gray-500 hover:text-gray-200"
                onClick={e => {
                  e.stopPropagation();
                  toggle(n.path);
                }}
              >
                {isCollapsed ? <ChevronRight className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
              </button>
            ) : (
              <span className="w-3.5" />
            )}
            <Folder className="w-3.5 h-3.5 text-gray-500 shrink-0" />
            <span className="truncate">{n.label}</span>
            <span className="ml-auto flex items-center gap-1">
              <button
                type="button"
                title="Move this group (with its datasets)"
                onClick={e => {
                  e.stopPropagation();
                  setMoving({ path: n.path, kind: 'group', to: parentOf(n.path) });
                }}
                className="hidden group-hover:inline text-gray-500 hover:text-gray-200"
              >
                <FolderInput className="w-3.5 h-3.5" />
              </button>
              {n.count === 0 && n.children.length === 0 && (
                <button
                  type="button"
                  title="Delete this empty group"
                  onClick={e => {
                    e.stopPropagation();
                    remove(n.path, 'group');
                  }}
                  className="hidden group-hover:inline text-gray-500 hover:text-red-400"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
              <span className="text-xs text-gray-500">{n.count}</span>
            </span>
          </div>
          {!isCollapsed && n.children.length > 0 && treeRows(n.children, depth + 1)}
        </div>
      );
    });

  const flatGroups = (list: Node[], out: Node[] = []): Node[] => {
    for (const n of list) {
      out.push(n);
      flatGroups(n.children, out);
    }
    return out;
  };

  return (
    <>
      <TopBar>
        <div>
          <h1 className="text-base sm:text-lg">Datasets</h1>
        </div>
        <div className="flex-1"></div>
        <div className="flex items-center gap-2">
          <Button
            className="text-white bg-slate-600 px-2 sm:px-3 py-1 rounded-md hover:bg-slate-500 transition-colors text-sm sm:text-base whitespace-nowrap"
            onClick={() => setIsSideBySideOpen(true)}
          >
            <span className="sm:hidden">Side-by-Side</span>
            <span className="hidden sm:inline">Build Side-by-Side</span>
          </Button>
          <Button
            className="text-white bg-slate-600 px-2 sm:px-3 py-1 rounded-md hover:bg-slate-500 transition-colors text-sm sm:text-base whitespace-nowrap flex items-center gap-1"
            onClick={newGroup}
          >
            <FolderPlus className="w-4 h-4" />
            <span className="hidden sm:inline">New Group</span>
          </Button>
          <Button
            className="text-white bg-slate-600 px-2 sm:px-3 py-1 rounded-md hover:bg-slate-500 transition-colors text-sm sm:text-base whitespace-nowrap"
            onClick={newDataset}
          >
            <span className="sm:hidden">+ New</span>
            <span className="hidden sm:inline">New Dataset</span>
          </Button>
        </div>
      </TopBar>

      <MainContent className="overflow-hidden">
        <div className="flex gap-4 h-full min-h-0 pb-2">
          <aside className="hidden md:block w-60 shrink-0 overflow-y-auto">
            <div
              className={classNames(
                'flex items-center gap-1 rounded px-1 py-0.5 cursor-pointer text-sm mb-1',
                group === null ? 'bg-blue-900/50 text-white' : 'text-gray-300 hover:bg-gray-800',
              )}
              onClick={() => setGroup(null)}
            >
              <span className="w-3.5" />
              <Folder className="w-3.5 h-3.5 text-gray-500" />
              All datasets
              <span className="ml-auto text-xs text-gray-500">{tree.datasets.length}</span>
            </div>
            <div
              className={classNames(
                'flex items-center gap-1 rounded px-1 py-0.5 cursor-pointer text-sm',
                group === '' ? 'bg-blue-900/50 text-white' : 'text-gray-300 hover:bg-gray-800',
              )}
              onClick={() => setGroup('')}
              title="Only the datasets straight in the Datasets folder"
            >
              <span className="w-3.5" />
              <Folder className="w-3.5 h-3.5 text-gray-500" />
              {ROOT_LABEL}
              <span className="ml-auto text-xs text-gray-500">
                {tree.datasets.filter(d => !d.path.includes('/')).length}
              </span>
            </div>
            {treeRows(nodes.children, 0)}
          </aside>

          <div className="min-w-0 flex-1 flex flex-col min-h-0">
            <div className="flex flex-wrap items-center gap-2 mb-2">
              <select
                value={group === null ? '\u0000' : group}
                onChange={e => setGroup(e.target.value === '\u0000' ? null : e.target.value)}
                className="md:hidden bg-gray-800 border border-gray-700 rounded-md text-sm px-2 py-1 max-w-full"
              >
                <option value={'\u0000'}>All datasets ({tree.datasets.length})</option>
                <option value="">{ROOT_LABEL}</option>
                {flatGroups(nodes.children).map(n => (
                  <option key={n.path} value={n.path}>
                    {n.path.split('/').join(' › ')} ({n.count})
                  </option>
                ))}
              </select>
              <div className="relative flex-1 min-w-[200px]">
                <Search className="absolute left-2 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-500" />
                <input
                  value={query}
                  onChange={e => setQuery(e.target.value)}
                  placeholder="Search datasets and groups"
                  className="w-full bg-gray-800 border border-gray-700 rounded-md text-sm pl-8 pr-7 py-1.5"
                />
                {query && (
                  <button
                    type="button"
                    onClick={() => setQuery('')}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-500 hover:text-gray-200"
                  >
                    <X className="w-4 h-4" />
                  </button>
                )}
              </div>
              <span className="text-xs text-gray-500">
                {shown.length} of {tree.datasets.length}
              </span>
            </div>
            {error && <div className="mb-2 text-sm text-red-400">{error}</div>}

            <div className="flex-1 min-h-0 overflow-auto rounded-lg border border-gray-800">
              <table className="w-full text-sm">
                <thead className="sticky top-0 z-10 bg-gray-900 text-gray-400 text-xs">
                  <tr>
                    <th className="px-3 py-2 text-left">Dataset</th>
                    <th className="px-3 py-2 text-left">Group</th>
                    <th className="px-3 py-2 text-right">Images</th>
                    <th className="px-3 py-2 text-right w-24">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map(d => (
                    <tr key={d.path} className="border-t border-gray-800 hover:bg-gray-900/60">
                      <td className="px-3 py-1.5">
                        <Link href={datasetHref(d.path)} className="text-gray-200 hover:text-blue-300">
                          {nameOf(d.path)}
                        </Link>
                      </td>
                      <td className="px-3 py-1.5 text-gray-400">
                        {parentOf(d.path) ? (
                          parentOf(d.path).split('/').join(' › ')
                        ) : (
                          <span className="text-gray-600">{ROOT_LABEL}</span>
                        )}
                      </td>
                      <td className="px-3 py-1.5 text-right text-gray-400">{d.images}</td>
                      <td className="px-3 py-1.5 text-right whitespace-nowrap">
                        <button
                          title="Move to another group"
                          className="text-gray-300 hover:bg-gray-700 p-2 rounded-full transition-colors"
                          onClick={() => setMoving({ path: d.path, kind: 'dataset', to: parentOf(d.path) })}
                        >
                          <FolderInput className="w-4 h-4" />
                        </button>
                        <button
                          title="Delete"
                          className="text-gray-200 hover:bg-red-600 p-2 rounded-full transition-colors"
                          onClick={() => remove(d.path, 'dataset')}
                        >
                          <FaRegTrashAlt />
                        </button>
                      </td>
                    </tr>
                  ))}
                  {shown.length === 0 && (
                    <tr>
                      <td colSpan={4} className="px-3 py-6 text-center text-gray-500">
                        {status === 'loading'
                          ? 'Loading…'
                          : status === 'error'
                            ? 'Could not read the Datasets folder'
                            : 'No datasets here'}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </MainContent>

      <Modal
        isOpen={moving !== null}
        onClose={() => setMoving(null)}
        title={moving?.kind === 'group' ? 'Move Group' : 'Move Dataset'}
        size="md"
      >
        {moving && (
          <div className="space-y-4 text-gray-200">
            <div className="text-sm text-gray-400">
              Move <span className="text-gray-200">{moving.path}</span>
              {moving.kind === 'group' ? ' and all its datasets' : ''} into another group. Its captions and prompt group
              go with it, and jobs that use it are pointed at the new place.
            </div>
            <SelectInput
              label="Group"
              value={moving.to}
              onChange={value => setMoving(m => (m ? { ...m, to: value } : m))}
              options={groupOptions(moving.kind === 'group' ? moving.path : undefined)}
            />
            <div className="flex justify-end gap-3">
              <button
                type="button"
                className="rounded-md bg-gray-700 px-4 py-2 text-gray-200 hover:bg-gray-600"
                onClick={() => setMoving(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={moving.to === parentOf(moving.path)}
                className="rounded-md bg-blue-600 px-4 py-2 text-white hover:bg-blue-700 disabled:opacity-50"
                onClick={doMove}
              >
                Move
              </button>
            </div>
          </div>
        )}
      </Modal>

      <SideBySideModal
        isOpen={isSideBySideOpen}
        onClose={() => setIsSideBySideOpen(false)}
        datasets={tree.datasets.map(d => d.path)}
        onBuilt={refresh}
      />
    </>
  );
}
