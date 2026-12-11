import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Info } from 'lucide-react';
import { copy } from './i18n';
import type { Lang } from './types';

export function RemoteImage({
  src,
  alt,
  lang,
  className = '',
  eager = false,
  retryable = false,
}: {
  src: string;
  alt: string;
  lang: Lang;
  className?: string;
  eager?: boolean;
  retryable?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // 局域网/弱网下个别图片会偶发中断，直接判定失败会让整屏卡片都变成占位。
  // 先自动重试两次（不改地址，避免破坏 /files 的签名），仍失败才显示占位。
  const [autoTries, setAutoTries] = useState(0);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    setFailed(false);
    setAttempt(0);
    setAutoTries(0);
    clearTimeout(retryTimer.current);
  }, [src]);
  useEffect(() => () => clearTimeout(retryTimer.current), []);
  useEffect(() => {
    if (!failed || autoTries >= 2) return;
    retryTimer.current = setTimeout(() => {
      setAutoTries((value) => value + 1);
      setAttempt((value) => value + 1);
      setFailed(false);
    }, 700 + autoTries * 1200);
    return () => clearTimeout(retryTimer.current);
  }, [failed, autoTries]);
  return failed && autoTries >= 2 ? (
    <div className={`image-fallback ${className}`}>
      <Info size={22} />
      <span>{copy[lang].imageError}</span>
      {retryable && (
        <button
          onClick={() => {
            setFailed(false);
            setAttempt((v) => v + 1);
          }}
        >
          {copy[lang].retryImage}
        </button>
      )}
    </div>
  ) : (
    <img
      key={`${src}-${attempt}`}
      className={className}
      src={src}
      alt={alt}
      loading={eager ? 'eager' : 'lazy'}
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}

export function Modal({
  children,
  onClose,
  label,
  className = '',
}: {
  children: ReactNode;
  onClose: () => void;
  label: string;
  className?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const dialog = ref.current!;
    const originalOverflow = document.body.style.overflow;
    dialog.showModal();
    document.body.style.overflow = 'hidden';
    return () => {
      dialog.close();
      document.body.style.overflow = originalOverflow;
    };
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={label}
      className={className}
      onCancel={(e) => {
        e.preventDefault();
        close.current();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) close.current();
      }}
    >
      <div className="modal-inner">{children}</div>
    </dialog>
  );
}
