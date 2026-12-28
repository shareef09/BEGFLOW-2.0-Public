import { useEffect, useState } from 'react';
import { Utensils } from 'lucide-react';

interface MenuItemImageProps {
  src: string | null | undefined;
  alt: string;
  className?: string;
  iconClassName?: string;
}

/**
 * Renders menu item photography safely with no-referrer policy and an automatic
 * clean fallback box if the image URL is missing, slow, or fails to load.
 */
export function MenuItemImage({
  src,
  alt,
  className = 'h-12 w-12',
  iconClassName = 'h-4 w-4',
}: MenuItemImageProps) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  if (!src || failed) {
    return (
      <div
        aria-hidden="true"
        className={`flex shrink-0 items-center justify-center rounded border border-slate-200 bg-slate-100 text-slate-400 ${className}`}
      >
        <Utensils className={iconClassName} />
      </div>
    );
  }

  return (
    <img
      src={src}
      alt={alt}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className={`shrink-0 rounded border border-slate-200 bg-slate-100 object-cover ${className}`}
    />
  );
}
