import React, { useState, useEffect, useCallback } from 'react';
import { Camera, Upload, Image as ImageIcon, FileText, Trash2, Loader2, X, Download, Play } from 'lucide-react';
import { INK, MUTED, GREEN, FONT_BODY, RULE, ALERT } from '../../theme/tokens';
import Card from '../../components/ui/Card';
import Button from '../../components/ui/Button';
import { loadMedia, uploadMedia, deleteMedia, createMediaSignedUrl, type MediaRow } from '../../supabase/fieldOps';
import { supabase } from '../../supabaseClient';
import { canAccess } from '../../lib/permissions';
import { loadMyProfile } from '../../supabase/profile';
import { confirmAsync } from '../../components/ui/Notifications';

interface Props {
  projectId: string;
}

type PreviewKind = 'image' | 'video' | 'pdf' | 'other';

function kindOf(fileName: string): PreviewKind {
  if (/\.(jpg|jpeg|png|webp|gif)$/i.test(fileName)) return 'image';
  if (/\.mp4$/i.test(fileName)) return 'video';
  if (/\.pdf$/i.test(fileName)) return 'pdf';
  return 'other';
}

export default function MediaLibraryPanel({ projectId }: Props) {
  const [media, setMedia] = useState<MediaRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [uploading, setUploading] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const [canWrite, setCanWrite] = useState(false);
  const [preview, setPreview] = useState<{ url: string; name: string; kind: PreviewKind } | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const data = await loadMedia(projectId);
      setMedia(data);
    } catch (err: any) {
      setLoadError(err?.message || 'Failed to load media.');
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    refresh();
    // Check if user can upload
    loadMyProfile().then((p) => {
      if (p) setCanWrite(canAccess(p.permissions, 'media:write') || canAccess(p.permissions, 'all'));
    });
  }, [refresh]);

  async function handleUpload(files: FileList | null) {
    if (!files || files.length === 0) return;
    setUploading(true);
    setActionError('');
    try {
      for (let i = 0; i < files.length; i++) {
        await uploadMedia(projectId, files[i]);
      }
      await refresh();
    } catch (err: any) {
      console.error('Upload failed:', err);
      setActionError(err?.message || 'Upload failed.');
    }
    setUploading(false);
  }

  async function openPreview(m: MediaRow) {
    setActionError('');
    try {
      const url = await createMediaSignedUrl(m.storage_path);
      setPreview({ url, name: m.file_name, kind: kindOf(m.file_name) });
    } catch (err: any) {
      console.error('Signed URL error:', err);
      setActionError(err?.message || 'Could not open file.');
    }
  }

  async function handleDownload(m: MediaRow) {
    setActionError('');
    try {
      const url = await createMediaSignedUrl(m.storage_path, { download: true });
      window.open(url, '_blank');
    } catch (err: any) {
      console.error('Download failed:', err);
      setActionError(err?.message || 'Download failed.');
    }
  }

  async function handleDelete(m: MediaRow) {
    const ok = await confirmAsync(`Delete “${m.file_name}”? This cannot be undone.`);
    if (!ok) return;
    setDeletingId(m.id);
    setActionError('');
    try {
      await deleteMedia(m);
      await refresh();
    } catch (err: any) {
      console.error('Delete failed:', err);
      setActionError(err?.message || 'Delete failed.');
    }
    setDeletingId(null);
  }

  if (loading) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: 40, color: MUTED, fontFamily: FONT_BODY }}>
        <Loader2 size={18} style={{ animation: 'spin 1s linear infinite' }} />
        Loading media…
      </div>
    );
  }

  if (loadError) {
    return (
      <Card style={{ padding: 30, textAlign: 'center' }}>
        <Camera size={24} style={{ color: ALERT, marginBottom: 8 }} />
        <div style={{ fontSize: 13, color: ALERT, marginBottom: 12 }}>{loadError}</div>
        <Button onClick={refresh} size="sm">Retry</Button>
      </Card>
    );
  }

  return (
    <div>
      {actionError && (
        <div style={{ background: 'var(--alert-bg)', color: ALERT, padding: 10, borderRadius: 8, fontSize: 13, marginBottom: 12 }}>
          {actionError}
        </div>
      )}

      {canWrite && (
        <div
          onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); }}
          onDrop={(e) => { e.preventDefault(); e.stopPropagation(); handleUpload(e.dataTransfer.files); }}
          style={{ border: `2px dashed ${RULE}`, borderRadius: 12, padding: 24, textAlign: 'center', marginBottom: 16, cursor: 'pointer' }}
          onClick={() => { const input = document.createElement('input'); input.type = 'file'; input.multiple = true; input.accept = 'image/*,video/mp4,application/pdf'; input.onchange = (e) => handleUpload((e.target as HTMLInputElement).files); input.click(); }}
        >
          <Upload size={24} style={{ color: MUTED, marginBottom: 8 }} />
          <div style={{ fontSize: 13, color: INK, fontWeight: 600, fontFamily: FONT_BODY }}>Upload</div>
          {uploading && <div style={{ marginTop: 8, fontSize: 12, color: MUTED }}>Uploading…</div>}
        </div>
      )}

      {media.length === 0 && (
        <Card style={{ padding: 40, textAlign: 'center' }}>
          <Camera size={24} style={{ color: MUTED, marginBottom: 8 }} />
          <div style={{ fontSize: 13, color: MUTED }}>No media uploaded for this project yet.</div>
        </Card>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(160px, 1fr))', gap: 10 }}>
        {media.map((m) => {
          const kind = kindOf(m.file_name);
          const deleting = deletingId === m.id;
          return (
            <Card
              key={m.id}
              style={{ padding: 0, overflow: 'hidden', cursor: 'pointer', opacity: deleting ? 0.5 : 1 }}
              onClick={() => openPreview(m)}
            >
              <div style={{ height: 120, background: 'var(--paper)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                {kind === 'image' ? (
                  <ImageIcon size={28} style={{ color: RULE }} />
                ) : kind === 'pdf' ? (
                  <FileText size={28} style={{ color: ALERT }} />
                ) : kind === 'video' ? (
                  <Play size={28} style={{ color: GREEN }} />
                ) : (
                  <Camera size={28} style={{ color: RULE }} />
                )}
              </div>
              <div style={{ padding: '8px 10px' }}>
                <div style={{ fontSize: 11, color: INK, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {m.file_name}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 2 }}>
                  <div style={{ fontSize: 10, color: MUTED }}>
                    {new Date(m.created_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })}
                  </div>
                  <div style={{ display: 'flex', gap: 4 }}>
                    <button
                      title="Download"
                      aria-label={`Download ${m.file_name}`}
                      onClick={(e) => { e.stopPropagation(); handleDownload(m); }}
                      style={{ border: 'none', background: 'none', cursor: 'pointer', padding: 2, color: MUTED, display: 'flex' }}
                    >
                      <Download size={13} />
                    </button>
                    {canWrite && (
                      <button
                        title="Delete"
                        aria-label={`Delete ${m.file_name}`}
                        disabled={deleting}
                        onClick={(e) => { e.stopPropagation(); handleDelete(m); }}
                        style={{ border: 'none', background: 'none', cursor: deleting ? 'wait' : 'pointer', padding: 2, color: ALERT, display: 'flex' }}
                      >
                        {deleting ? <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} /> : <Trash2 size={13} />}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </Card>
          );
        })}
      </div>

      {/* File preview modal */}
      {preview && (
        <div
          onClick={() => setPreview(null)}
          style={{ position: 'fixed', inset: 0, zIndex: 100, background: 'rgba(0,0,0,0.85)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}
        >
          <div onClick={(e) => e.stopPropagation()} style={{ position: 'relative', maxWidth: '90vw', maxHeight: '90vh' }}>
            <button
              onClick={() => setPreview(null)}
              style={{ position: 'absolute', top: -12, right: -12, background: 'rgba(255,255,255,0.9)', border: 'none', borderRadius: '50%', width: 32, height: 32, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1 }}
            >
              <X size={16} color='#333' />
            </button>
            {preview.kind === 'image' && (
              <img src={preview.url} alt={preview.name} style={{ maxWidth: '90vw', maxHeight: '85vh', borderRadius: 8, objectFit: 'contain' }} />
            )}
            {preview.kind === 'video' && (
              <video src={preview.url} controls autoPlay style={{ maxWidth: '90vw', maxHeight: '85vh', borderRadius: 8 }} />
            )}
            {preview.kind === 'pdf' && (
              <iframe src={preview.url} title={preview.name} style={{ width: '80vw', height: '85vh', border: 'none', borderRadius: 8, background: '#FFFFFF' }} />
            )}
            {preview.kind === 'other' && (
              <div style={{ background: 'rgba(255,255,255,0.95)', borderRadius: 8, padding: 30, textAlign: 'center', fontFamily: FONT_BODY }}>
                <Camera size={28} style={{ color: MUTED, marginBottom: 10 }} />
                <div style={{ fontSize: 13, color: INK, marginBottom: 14 }}>No inline preview for this file type.</div>
                <a
                  href={preview.url}
                  target="_blank"
                  rel="noreferrer"
                  style={{ color: GREEN, fontWeight: 600, fontSize: 13, textDecoration: 'none', border: `1px solid ${RULE}`, padding: '8px 16px', borderRadius: 8 }}
                >
                  Open file
                </a>
              </div>
            )}
            <div style={{ textAlign: 'center', marginTop: 8 }}>
              <span style={{ fontSize: 12, color: 'rgba(255,255,255,0.7)' }}>{preview.name}</span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
