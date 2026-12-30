import { fireEvent, render, screen } from "@testing-library/react";
import { ObjectId } from "bson";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import type { ObjectFormData } from "@/types/objects";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ObjectForm } from "./ObjectForm";

vi.mock("@/components/dialogs/SummarizeDialog", () => ({
  SummarizeDialog: ({ open, objectId }: { open: boolean; objectId?: string }) =>
    open ? <span>Target {objectId}</span> : null,
}));

it("enables summary generation only for a saved single-clip conversation", () => {
  const clip = { start: new Date(1000), end: new Date(31000) };
  const draft = { isConversation: true, timeRanges: [clip] };
  const saved = { ...draft, _id: new ObjectId() };
  const form = (object: ObjectFormData) => (
    <MemoryRouter>
      <TooltipProvider>
        <ObjectForm object={object} hideDetails hideIconName />
      </TooltipProvider>
    </MemoryRouter>
  );
  const { rerender } = render(form(draft));
  expect(screen.queryByText("Generate Summary")).toBeNull();
  rerender(form({ ...saved, timeRanges: [clip, clip] }));
  expect(screen.queryByText("Generate Summary")).toBeNull();
  rerender(form(saved));
  fireEvent.click(screen.getByRole("button", { name: "Generate Summary" }));
  expect(screen.getByText("Target " + saved._id.toString())).toBeTruthy();
});
