import zenoLogoUrl from "@/assets/zeno-logo.png";
import { cn } from "@/components/lib/utils.js";

export function ZCodeAboutLogo({ className }: { className?: string }) {
  return (
    <img
      src={zenoLogoUrl}
      alt=""
      aria-hidden="true"
      draggable={false}
      className={cn("shrink-0 select-none object-contain", className)}
    />
  );
}

export function ZCodeWordmarkLogo({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "inline-block select-none whitespace-nowrap text-current text-ui-base font-semibold leading-none tracking-tight",
        className,
      )}
      aria-hidden="true"
    >
      Zeno
    </span>
  );
}
