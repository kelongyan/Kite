import { Button } from "@/components/ui/button";
import { useMessages } from "@/modules/i18n";
import { ArrowTurnBackwardIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";

export function PalettePageHeader({
  title,
  onBack,
  focusBack,
}: {
  title: string;
  onBack: () => void;
  focusBack?: boolean;
}) {
  const back = useMessages().mainShell.commandPalette.back;
  return (
    <div className="flex min-w-0 items-center gap-2 p-1 pb-0">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        onClick={onBack}
        autoFocus={focusBack}
      >
        <HugeiconsIcon icon={ArrowTurnBackwardIcon} strokeWidth={1.75} />
        {back}
      </Button>
      <h2 className="min-w-0 wrap-anywhere text-[13px] font-medium">{title}</h2>
    </div>
  );
}
