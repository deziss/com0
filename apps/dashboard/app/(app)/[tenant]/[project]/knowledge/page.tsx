'use client';

import { use, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useQuery as useApolloQuery } from '@apollo/client';
import { toast } from 'sonner';
import { BookOpen, FileText, Plus, Trash2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input, Label, Textarea } from '@/components/ui/input';
import { api, Com0Error } from '@/lib/api/client';
import { PROJECT_BY_SLUG } from '@/lib/gql/queries';
import { cn } from '@/lib/utils';

interface KnowledgeBase {
  id: string;
  name: string;
  description: string | null;
  status: 'PROVISIONING' | 'READY' | 'REINDEXING' | 'ERROR';
  embedModel: string;
  embedDims: number;
  vectorStore: string;
  documentCount: number;
  chunkCount: number;
  createdAt: string;
}

interface Document {
  id: string;
  source: 'UPLOAD' | 'URL' | 'NOTION' | 'CONFLUENCE' | 'GDRIVE' | 'SLACK_EXPORT' | 'S3' | 'WEBHOOK';
  title: string | null;
  uri: string | null;
  contentType: string | null;
  byteSize: number | null;
  chunkCount: number;
  ingestStatus: string;
  createdAt: string;
}

interface KBDetail extends KnowledgeBase {
  documents: Document[];
}

export default function KnowledgePage({
  params,
}: {
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant, project } = use(params);
  const tenantId = tenant;

  const { data: projectData } = useApolloQuery<{ project: { id: string } | null }>(PROJECT_BY_SLUG, {
    variables: { tenantId, slug: project },
  });
  const projectId = projectData?.project?.id;

  const qc = useQueryClient();
  const [selected, setSelected] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [showIngest, setShowIngest] = useState(false);

  const list = useQuery<KnowledgeBase[]>({
    queryKey: ['kbs', tenantId, projectId],
    enabled: Boolean(projectId),
    queryFn: () =>
      api<KnowledgeBase[]>({
        method: 'GET',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/knowledge-bases`,
      }),
  });

  const detail = useQuery<KBDetail>({
    queryKey: ['kb', tenantId, projectId, selected],
    enabled: Boolean(projectId && selected),
    queryFn: () =>
      api<KBDetail>({
        method: 'GET',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/knowledge-bases/${selected}`,
      }),
    refetchInterval: 5_000,
  });

  const removeKB = useMutation({
    mutationFn: (id: string) => {
      if (!projectId) throw new Error('Project not loaded');
      return api({
        method: 'DELETE',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/knowledge-bases/${id}`,
      });
    },
    onSuccess: () => {
      setSelected(null);
      qc.invalidateQueries({ queryKey: ['kbs', tenantId, projectId] });
    },
  });

  const removeDoc = useMutation({
    mutationFn: (docId: string) => {
      if (!projectId) throw new Error('Project not loaded');
      return api({
        method: 'DELETE',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/knowledge-bases/${selected}/documents/${docId}`,
      });
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['kb', tenantId, projectId, selected] }),
  });

  return (
    <div className="grid grid-cols-[360px_1fr] gap-4 -m-2 h-[calc(100vh-3rem)]">
      <aside className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) flex flex-col overflow-hidden">
        <header className="px-4 py-3 border-b border-(--color-border) flex items-center justify-between">
          <h2 className="text-base font-semibold">Knowledge bases</h2>
          <Button size="sm" onClick={() => setShowCreate(true)}>
            <Plus className="size-4" />
            New
          </Button>
        </header>
        <div className="overflow-y-auto flex-1">
          {list.isLoading ? (
            <p className="p-4 text-sm text-(--color-fg-muted)">Loading…</p>
          ) : (list.data ?? []).length === 0 ? (
            <p className="p-4 text-sm text-(--color-fg-muted)">
              No knowledge bases. Create one to enable RAG for an agent.
            </p>
          ) : (
            list.data!.map((kb) => (
              <button
                type="button"
                key={kb.id}
                onClick={() => setSelected(kb.id)}
                className={cn(
                  'w-full text-left px-4 py-3 border-b border-(--color-border) hover:bg-(--color-bg-muted) transition',
                  selected === kb.id && 'bg-(--color-bg-muted)',
                )}
              >
                <div className="flex items-center gap-2">
                  <BookOpen className="size-4 text-(--color-fg-muted)" />
                  <p className="font-medium truncate">{kb.name}</p>
                </div>
                {kb.description ? (
                  <p className="text-xs text-(--color-fg-muted) mt-0.5 line-clamp-2">{kb.description}</p>
                ) : null}
                <p className="text-[11px] text-(--color-fg-muted) mt-1 font-mono">
                  {kb.documentCount} docs · {kb.chunkCount} chunks · {kb.embedModel}
                </p>
                <span
                  className={cn(
                    'inline-block mt-1 rounded-full px-2 py-0.5 text-[10px]',
                    kb.status === 'READY'
                      ? 'bg-(--color-success)/15 text-(--color-success)'
                      : kb.status === 'ERROR'
                        ? 'bg-(--color-danger)/15 text-(--color-danger)'
                        : 'bg-(--color-warning)/15',
                  )}
                >
                  {kb.status}
                </span>
              </button>
            ))
          )}
        </div>
      </aside>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) flex flex-col overflow-hidden">
        {showCreate && projectId ? (
          <CreateKBCard
            tenantId={tenantId}
            projectId={projectId}
            onClose={() => setShowCreate(false)}
            onCreated={() => qc.invalidateQueries({ queryKey: ['kbs', tenantId, projectId] })}
          />
        ) : null}

        {detail.data ? (
          <>
            <header className="px-5 py-4 border-b border-(--color-border) flex items-center justify-between">
              <div>
                <p className="font-semibold">{detail.data.name}</p>
                <p className="text-xs text-(--color-fg-muted)">
                  {detail.data.embedModel} · {detail.data.embedDims}-dim · {detail.data.vectorStore}
                </p>
              </div>
              <div className="flex gap-2">
                <Button variant="outline" onClick={() => setShowIngest(true)}>
                  <Plus className="size-4" />
                  Ingest document
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => {
                    if (window.confirm(`Delete "${detail.data?.name}" and all documents?`)) {
                      removeKB.mutate(detail.data!.id);
                    }
                  }}
                  aria-label="Delete knowledge base"
                >
                  <Trash2 className="size-4 text-(--color-danger)" />
                </Button>
              </div>
            </header>

            {showIngest && projectId && selected ? (
              <IngestCard
                tenantId={tenantId}
                projectId={projectId}
                kbId={selected}
                onClose={() => setShowIngest(false)}
                onIngested={() =>
                  qc.invalidateQueries({ queryKey: ['kb', tenantId, projectId, selected] })
                }
              />
            ) : null}

            <div className="flex-1 overflow-y-auto">
              {detail.data.documents.length === 0 ? (
                <p className="px-5 py-6 text-sm text-(--color-fg-muted)">
                  No documents yet. Add one above.
                </p>
              ) : (
                <table className="w-full text-sm">
                  <thead className="bg-(--color-bg-muted) text-xs uppercase tracking-wider text-(--color-fg-muted) sticky top-0">
                    <tr>
                      <th className="px-5 py-2 text-left">Document</th>
                      <th className="px-5 py-2 text-left">Source</th>
                      <th className="px-5 py-2 text-right">Chunks</th>
                      <th className="px-5 py-2 text-right">Status</th>
                      <th className="w-12" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-(--color-border)">
                    {detail.data.documents.map((d) => (
                      <tr key={d.id} className="hover:bg-(--color-bg-muted)/40">
                        <td className="px-5 py-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <FileText className="size-4 text-(--color-fg-muted) shrink-0" />
                            <div className="min-w-0">
                              <p className="font-medium truncate">{d.title ?? d.uri ?? d.id}</p>
                              {d.byteSize ? (
                                <p className="text-[11px] text-(--color-fg-muted)">
                                  {formatBytes(d.byteSize)} · {d.contentType ?? 'unknown'}
                                </p>
                              ) : null}
                            </div>
                          </div>
                        </td>
                        <td className="px-5 py-2 text-xs uppercase tracking-wider text-(--color-fg-muted)">
                          {d.source}
                        </td>
                        <td className="px-5 py-2 text-right tabular-nums text-xs">{d.chunkCount}</td>
                        <td className="px-5 py-2 text-right">
                          <span
                            className={cn(
                              'rounded-full px-2 py-0.5 text-[11px] font-medium',
                              d.ingestStatus === 'READY'
                                ? 'bg-(--color-success)/15 text-(--color-success)'
                                : d.ingestStatus === 'ERROR'
                                  ? 'bg-(--color-danger)/15 text-(--color-danger)'
                                  : 'bg-(--color-warning)/15',
                            )}
                          >
                            {d.ingestStatus}
                          </span>
                        </td>
                        <td className="px-2">
                          <Button
                            variant="ghost"
                            size="icon"
                            onClick={() => {
                              if (window.confirm('Delete this document?')) removeDoc.mutate(d.id);
                            }}
                            aria-label="Delete document"
                          >
                            <Trash2 className="size-4 text-(--color-danger)" />
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </>
        ) : !showCreate ? (
          <div className="flex-1 grid place-items-center text-sm text-(--color-fg-muted)">
            Select a knowledge base to manage documents
          </div>
        ) : null}
      </section>
    </div>
  );
}

function CreateKBCard({
  tenantId,
  projectId,
  onClose,
  onCreated,
}: {
  tenantId: string;
  projectId: string;
  onClose: () => void;
  onCreated: () => void;
}) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [embedModel, setEmbedModel] = useState('bge-large-en-v1.5');

  const create = useMutation({
    mutationFn: () => {
      if (!projectId) throw new Error('Project not loaded');
      return api<KnowledgeBase>({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/knowledge-bases`,
        body: { name, description: description || undefined, embedModel },
      });
    },
    onSuccess: () => {
      toast.success('Knowledge base created');
      onCreated();
      onClose();
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  return (
    <section className="border-b border-(--color-border) p-5 relative">
      <Button
        variant="ghost"
        size="icon"
        className="absolute top-3 right-3"
        onClick={onClose}
        aria-label="Close"
      >
        <X className="size-4" />
      </Button>
      <h3 className="text-base font-semibold mb-3">New knowledge base</h3>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label htmlFor="kbn">Name</Label>
          <Input id="kbn" value={name} onChange={(e) => setName(e.target.value)} placeholder="Product docs" />
        </div>
        <div>
          <Label htmlFor="kbe">Embedding model</Label>
          <select
            id="kbe"
            value={embedModel}
            onChange={(e) => setEmbedModel(e.target.value)}
            className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
          >
            <option value="bge-large-en-v1.5">bge-large-en-v1.5 (1024)</option>
            <option value="text-embedding-3-large">text-embedding-3-large (3072)</option>
            <option value="text-embedding-3-small">text-embedding-3-small (1536)</option>
          </select>
        </div>
        <div className="col-span-2">
          <Label htmlFor="kbd">Description (optional)</Label>
          <Textarea id="kbd" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />
        </div>
      </div>
      <div className="flex justify-end mt-4 gap-2">
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <Button onClick={() => create.mutate()} disabled={!name.trim() || create.isPending}>
          {create.isPending ? 'Creating…' : 'Create'}
        </Button>
      </div>
    </section>
  );
}

function IngestCard({
  tenantId,
  projectId,
  kbId,
  onClose,
  onIngested,
}: {
  tenantId: string;
  projectId: string;
  kbId: string;
  onClose: () => void;
  onIngested: () => void;
}) {
  const [source, setSource] = useState<'UPLOAD' | 'URL' | 'WEBHOOK'>('URL');
  const [title, setTitle] = useState('');
  const [uri, setUri] = useState('');
  const [text, setText] = useState('');
  const [file, setFile] = useState<File | null>(null);

  const ingest = useMutation({
    mutationFn: async () => {
      if (!projectId) throw new Error('Project not loaded');
      
      let finalUri = uri;
      
      if (source === 'UPLOAD' && file) {
        // 1. Get presigned URL
        const presignRes = await api<{ url: string; uri: string }>({
          method: 'POST',
          path: `/v1/uploads/presign`,
          body: {
            kind: 'knowledge',
            contentType: file.type || 'application/octet-stream',
            byteSize: file.size,
            filename: file.name
          }
        });
        
        // 2. Upload file to S3
        const s3Res = await fetch(presignRes.url, {
          method: 'PUT',
          body: file,
          headers: {
            'Content-Type': file.type || 'application/octet-stream'
          }
        });
        
        if (!s3Res.ok) {
          throw new Error('Failed to upload file to S3');
        }
        
        finalUri = presignRes.uri;
      }

      return api<Document>({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/knowledge-bases/${kbId}/documents`,
        body: {
          source,
          title: title || undefined,
          uri: finalUri || undefined,
          text: source === 'UPLOAD' ? undefined : (text || undefined),
        },
      });
    },
    onSuccess: () => {
      toast.success('Document queued for ingest');
      onIngested();
      onClose();
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  return (
    <section className="border-b border-(--color-border) p-5 relative bg-(--color-bg-muted)/40">
      <Button
        variant="ghost"
        size="icon"
        className="absolute top-3 right-3"
        onClick={onClose}
        aria-label="Close"
      >
        <X className="size-4" />
      </Button>
      <h3 className="text-base font-semibold mb-3">Ingest document</h3>
      <div className="grid grid-cols-[140px_1fr] gap-3">
        <div>
          <Label htmlFor="ds">Source</Label>
          <select
            id="ds"
            value={source}
            onChange={(e) => setSource(e.target.value as typeof source)}
            className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
          >
            <option value="URL">URL</option>
            <option value="UPLOAD">Upload</option>
            <option value="WEBHOOK">Webhook</option>
          </select>
        </div>
        <div>
          <Label htmlFor="dt">Title (optional)</Label>
          <Input id="dt" value={title} onChange={(e) => setTitle(e.target.value)} />
        </div>
      </div>
      {source === 'UPLOAD' ? (
        <div className="mt-3">
          <Label htmlFor="df">File</Label>
          <input
            id="df"
            type="file"
            className="block w-full text-xs mt-1"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (!f) return;
              setFile(f);
              if (!title) setTitle(f.name);
            }}
          />
        </div>
      ) : source === 'URL' ? (
        <div className="mt-3">
          <Label htmlFor="du">URL</Label>
          <Input id="du" value={uri} onChange={(e) => setUri(e.target.value)} placeholder="https://docs.your-app.com/page.html" />
        </div>
      ) : null}
      
      {source !== 'UPLOAD' && (
        <div className="mt-3">
          <Label htmlFor="dx" hint="Or paste text directly. Either uri or text is required.">
            Text
          </Label>
          <Textarea id="dx" rows={6} value={text} onChange={(e) => setText(e.target.value)} />
        </div>
      )}
      <div className="flex justify-end mt-4 gap-2">
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <Button
          onClick={() => ingest.mutate()}
          disabled={(!file && !uri.trim() && !text.trim()) || ingest.isPending}
        >
          {ingest.isPending ? 'Queueing…' : 'Ingest'}
        </Button>
      </div>
    </section>
  );
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
