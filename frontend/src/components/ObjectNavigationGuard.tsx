import { useEffect } from "react";
import { useBlocker } from "react-router-dom";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

// beforeunload does not fire for a React Router transition. Wait for the
// entire draft, including edits made during a write, before opening export.
export function ObjectNavigationGuard({
  pending,
  saving,
  autoSave,
  saveFailed,
  save,
}: {
  pending: boolean;
  saving: boolean;
  autoSave: boolean;
  saveFailed: boolean;
  save: () => Promise<void>;
}) {
  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    (pending || saving) && currentLocation.pathname !== nextLocation.pathname
  );

  useEffect(() => {
    if (blocker.state !== "blocked" || saving) return;
    if (!pending) {
      blocker.proceed();
    } else if (saveFailed) {
      // Stay on this card so the existing retry/conflict UI remains visible.
      blocker.reset();
    } else if (autoSave) {
      void save();
    }
  }, [blocker, pending, saving, autoSave, saveFailed, save]);

  if (
    blocker.state !== "blocked" || autoSave || saving || saveFailed || !pending
  ) {
    return null;
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) blocker.reset();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Save changes before leaving?</DialogTitle>
          <DialogDescription>
            The next page will use the last saved version of this object.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={blocker.reset}>Stay</Button>
          <Button variant="destructive" onClick={blocker.proceed}>
            Discard and leave
          </Button>
          <Button onClick={() => void save()}>Save and continue</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
