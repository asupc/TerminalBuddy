import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Upload, X, XCircle } from 'lucide-react';
import type { TerminalUpload } from './hooks/useDragDrop';
import './TerminalUploadProgress.css';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

const STATUS_TEXT: Record<TerminalUpload['status'], string> = {
  preparing: '准备上传',
  uploading: '正在上传',
  saving: '等待服务端确认',
  completed: '上传完成',
  failed: '上传失败',
};

function UploadItem({ upload, onDismiss }: { upload: TerminalUpload; onDismiss: (id: string) => void }) {
  const uploadedRef = useRef(upload.uploadedBytes);
  uploadedRef.current = upload.uploadedBytes;
  const [speed, setSpeed] = useState(0);
  useEffect(() => {
    if (upload.status !== 'uploading') return;
    let lastBytes = uploadedRef.current;
    let lastTime = performance.now();
    // 定时采样确保传输暂停时速率也能归零，不会一直停留在最后一次非零读数。
    const timer = setInterval(() => {
      const now = performance.now();
      const bytes = uploadedRef.current;
      setSpeed(Math.max(0, (bytes - lastBytes) * 1000 / (now - lastTime)));
      lastBytes = bytes;
      lastTime = now;
    }, 500);
    return () => clearInterval(timer);
  }, [upload.status]);
  const completed = upload.status === 'completed';
  const failed = upload.status === 'failed';
  // 最后一个文件块发出后仍需等待服务端保存成功，确认前不提前显示 100%。
  const percent = completed ? 100 : upload.totalBytes
    ? Math.min(99.9, upload.uploadedBytes / upload.totalBytes * 100) : 0;
  const percentText = `${percent.toFixed(1)}%`;
  return (
    <div className={`terminal-upload-item${failed ? ' failed' : completed ? ' completed' : ''}`}>
      <div className="terminal-upload-heading">
        {completed ? <CheckCircle2 size={16} aria-hidden="true" /> : failed
          ? <XCircle size={16} aria-hidden="true" /> : <Upload size={16} aria-hidden="true" />}
        <span className="terminal-upload-name" title={upload.name}>{upload.name}</span>
        <span className="terminal-upload-status" role="status">{STATUS_TEXT[upload.status]}</span>
        {(completed || failed) && (
          <button className="terminal-upload-dismiss" onClick={() => onDismiss(upload.id)} title="关闭上传提示" aria-label="关闭上传提示">
            <X size={14} aria-hidden="true" />
          </button>
        )}
      </div>
      <div className="terminal-upload-details">
        <span>已上传 <strong>{formatBytes(upload.uploadedBytes)}</strong></span>
        <span>总大小 <strong>{upload.totalBytes === null ? '计算中…' : formatBytes(upload.totalBytes)}</strong></span>
        <span>上传速率 <strong>{formatBytes(upload.status === 'uploading' ? speed : 0)}/s</strong></span>
      </div>
      <div className="terminal-upload-progress-row">
        <div
          className="terminal-upload-track"
          role="progressbar"
          aria-label={`${upload.name} 上传总进度`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Number(percent.toFixed(1))}
        >
          <div className="terminal-upload-fill" style={{ width: percentText }} />
        </div>
        <span className="terminal-upload-percent">{percentText}</span>
      </div>
      {upload.error && <div className="terminal-upload-error" role="alert">{upload.error}</div>}
    </div>
  );
}

export function TerminalUploadProgress({ uploads, onDismiss }: { uploads: TerminalUpload[]; onDismiss: (id: string) => void }) {
  if (!uploads.length) return null;
  return (
    <div className="terminal-upload-overlay" aria-label="文件上传进度">
      {uploads.map(upload => <UploadItem key={upload.id} upload={upload} onDismiss={onDismiss} />)}
    </div>
  );
}
