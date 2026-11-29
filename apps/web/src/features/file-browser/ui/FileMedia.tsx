import { useFileUrl } from "../api/useFileUrl";
import type { FileLocation } from "../api/fileUrl";

interface MediaProps {
  name: string;
  kind: "image" | "video";
  className: string;
}

export function FileMedia({ file, ...props }: MediaProps & { file: FileLocation }) {
  const media = useFileUrl(...file);
  return <FileMediaElement media={media} {...props} />;
}

export function FileMediaElement({
  media,
  name,
  kind,
  className,
}: MediaProps & { media: ReturnType<typeof useFileUrl> }) {
  if (media.failed)
    return (
      <span role="status" className="text-text-muted block px-3 py-4 text-sm">
        Preview unavailable for {name}.
      </span>
    );
  if (!media.url)
    return <span className="text-text-muted px-3 py-4 text-sm">Loading preview…</span>;
  return kind === "video" ? (
    <video
      src={media.url}
      aria-label={name}
      controls
      playsInline
      preload="metadata"
      className={className}
      onLoadedMetadata={(event) => media.onLoadedMetadata(event.currentTarget, false)}
      onTimeUpdate={(event) => media.onProgress(event.currentTarget)}
      onError={(event) => void media.onError(event.currentTarget)}
    />
  ) : (
    <img
      src={media.url}
      alt={name}
      loading="lazy"
      className={className}
      onLoad={(event) => media.onProgress(event.currentTarget)}
      onError={(event) => void media.onError(event.currentTarget)}
    />
  );
}
