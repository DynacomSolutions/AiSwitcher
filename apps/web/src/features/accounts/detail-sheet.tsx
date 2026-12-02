import type * as React from "react";

import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";

/** A side sheet on the right. The route owns its open state: closing it goes back to the list. */
export function DetailSheet({ title, description, onClose, children }: { title: string; description: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="right" closeLabel="Close details" className="overflow-y-auto" aria-describedby="identity-detail-description">
        <div className="flex min-h-14 shrink-0 items-center border-b px-4 pr-12">
          <SheetTitle className="min-w-0 break-words text-section font-semibold">{title}</SheetTitle>
          <SheetDescription id="identity-detail-description" className="sr-only">{description}</SheetDescription>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-4">{children}</div>
      </SheetContent>
    </Sheet>
  );
}

