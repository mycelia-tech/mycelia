import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { callResource } from "@/lib/api";
import { z } from "zod";
import { zPrompt, zServerConfig } from "@myceliasdk/config.ts";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { ModelSelector } from "@/components/ModelSelector";
import { CheckCircle2, Loader2, XCircle } from "lucide-react";
import { toast } from "sonner";
import type { Prompt } from "@/types/config";

const SERVER_CONFIG_ID = "000000000000000000000000";

interface SummarizeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  startDate: Date;
  endDate: Date;
  objectId?: string;
  initialNotes?: string;
  onQueued?: (jobId: string) => void;
  title?: string;
  description?: string;
  defaultModel?: string;
}

export function SummarizeDialog({
  open,
  onOpenChange,
  startDate,
  endDate,
  objectId,
  initialNotes = "",
  onQueued,
  title = "Summarize Range",
  description =
    "Create a summary of all conversations within the selected time range.",
  defaultModel = "small",
}: SummarizeDialogProps) {
  const [summarizePrompt, setSummarizePrompt] = useState("");
  const [recordingNotes, setRecordingNotes] = useState(initialNotes);
  const [prompts, setPrompts] = useState<Prompt[]>([]);
  const [selectedModel, setSelectedModel] = useState<string>(defaultModel);
  // Set when the model was picked from a specific provider's group; the job
  // then routes to that provider only.
  const [selectedProviderId, setSelectedProviderId] = useState<
    string | undefined
  >(undefined);
  const [modelSource, setModelSource] = useState("Inference default");
  const [selectedPromptId, setSelectedPromptId] = useState<string>("custom");
  const [jobStatus, setJobStatus] = useState<string | null>(null);
  const [loadingDefaults, setLoadingDefaults] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) setRecordingNotes(initialNotes);
  }, [open, initialNotes]);

  useEffect(() => {
    let active = true;
    if (open) {
      const fetchData = async () => {
        setLoadingDefaults(true);
        // Prompt selection never changes the model route.
        setSelectedModel(defaultModel);
        setSelectedProviderId(undefined);

        try {
          const [configData, promptsData, workerDefaultsData] = await Promise
            .all([
              callResource("mongo", {
                action: "findOne",
                collection: "configs",
                query: { _id: { $oid: SERVER_CONFIG_ID } },
              }),
              callResource("mongo", {
                action: "find",
                collection: "prompts",
                query: {},
                options: { sort: { name: 1 } },
              }),
              callResource("jobs", {
                action: "get_worker_defaults",
                workerType: "summarization",
              }),
            ]);

          if (!active) return;
          const config = configData ? zServerConfig.parse(configData) : null;
          const parsedPrompts = z.array(zPrompt).parse(promptsData);
          setPrompts(parsedPrompts);

          const workerModel =
            typeof workerDefaultsData?.defaults?.model === "string"
              ? workerDefaultsData.defaults.model.trim()
              : "";
          // The highest-priority enabled profile supplies the default alias.
          const primaryProfile = config?.llmProfiles?.profiles
            .filter((profile) => profile.enabled)
            .sort((a, b) =>
              a.priority - b.priority || a.name.localeCompare(b.name) ||
              a.id.localeCompare(b.id)
            )[0];
          const inferenceDefault = workerModel ||
            primaryProfile?.defaultAlias ||
            config?.llm?.model || config?.inference?.model || defaultModel;
          const inferenceSource = workerModel
            ? "Summaries route"
            : "Inference default";
          setSelectedModel(inferenceDefault);
          setModelSource(inferenceSource);

          const defaultId = config?.prompts?.summarization_system?.toString();
          if (defaultId) {
            const defaultPrompt = parsedPrompts.find((p) =>
              p._id.toString() === defaultId
            );
            if (defaultPrompt) {
              setSelectedPromptId(defaultId);
              setSummarizePrompt(defaultPrompt.text);
            }
          }
        } catch (e) {
          if (!active) return;
          console.error("Failed to fetch prompts or config", e);
          setError("Failed to load prompts");
        } finally {
          if (active) setLoadingDefaults(false);
        }
      };
      fetchData();
    } else {
      resetDialog();
    }
    return () => {
      active = false;
    };
  }, [open, defaultModel]);

  const resetDialog = () => {
    setJobStatus(null);
    setError(null);
    setSummarizePrompt("");
    setSelectedPromptId("custom");
  };

  const selectedPrompt = prompts.find((p) =>
    p._id.toString() === selectedPromptId
  );

  const handlePromptChange = (promptId: string) => {
    setSelectedPromptId(promptId);
    setSummarizePrompt(
      prompts.find((p) => p._id.toString() === promptId)?.text ?? "",
    );
  };

  const handleSubmit = async () => {
    if (loadingDefaults) return;
    setJobStatus("starting");
    setError(null);

    try {
      const response = await callResource("jobs", {
        action: "enqueue",
        data: {
          type: "summarization",
          start: startDate,
          end: endDate,
          ...(summarizePrompt.trim()
            ? {
              prompt: summarizePrompt,
              promptName: selectedPrompt?.name ?? "Custom",
            }
            : {}),
          ...(recordingNotes.trim()
            ? { recordingNotes: recordingNotes.trim() }
            : {}),
          ...(selectedModel ? { model: selectedModel } : {}),
          // Omit rather than pass undefined: EJSON turns undefined into null.
          ...(selectedProviderId
            ? { providerProfileId: selectedProviderId }
            : {}),
          ...(objectId ? { objectId, allowExisting: true } : {}),
        },
        trigger: {
          type: "manual",
          reason: `Manual summarization from ${
            objectId ? "conversation" : "timeline"
          }`,
        },
      }) as { jobId?: string; jobType?: string };

      const jobId = response.jobId;
      if (!jobId) {
        throw new Error("No job ID returned");
      }

      // Job enqueued successfully - close dialog immediately and show toast
      toast.success("Summarization job queued", {
        description: onQueued
          ? "The new version will appear here."
          : "Check Jobs to track progress.",
        duration: 5000,
      });
      onQueued?.(jobId);
      onOpenChange(false);
    } catch (e) {
      console.error("Failed to start summarization", e);
      setError("Failed to start summarization job");
      setJobStatus(null);
    }
  };

  const getButtonText = () => {
    if (loadingDefaults) return "Loading defaults...";
    switch (jobStatus) {
      case "starting":
        return "Starting...";
      case "waiting":
        return "Waiting...";
      case "active":
        return "Processing...";
      case "delayed":
        return "Delayed...";
      case "completed":
        return "Completed";
      case "failed":
        return "Failed";
      default:
        return "Generate summary";
    }
  };

  const isJobInProgress = jobStatus &&
    ["starting", "waiting", "active", "delayed"].includes(jobStatus);
  const isJobComplete = jobStatus === "completed";
  const isJobFailed = jobStatus === "failed";
  const isButtonDisabled = loadingDefaults || isJobInProgress || isJobComplete;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-[520px]">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="grid w-full gap-4 py-4">
          {error && (
            <div className="flex items-center gap-2 rounded-md bg-destructive/10 p-3 text-sm text-destructive">
              <XCircle className="h-4 w-4" />
              {error}
            </div>
          )}

          <div className="grid gap-2">
            <Label>Model</Label>
            <ModelSelector
              value={selectedModel}
              onChange={(model) => {
                setSelectedModel(model);
                setModelSource("Selected for this job");
              }}
              providerValue={selectedProviderId}
              onSelectWithProvider={(_model, providerProfileId) =>
                setSelectedProviderId(providerProfileId)}
              disabled={loadingDefaults || isJobInProgress || isJobComplete}
              placeholder="Select model..."
              prefetch={open}
            />
            <p className="text-xs text-muted-foreground">
              {modelSource}: <span className="font-mono">{selectedModel}</span>
            </p>
          </div>

          <div className="grid gap-2">
            <div className="flex items-center justify-between">
              <Label htmlFor="prompt-select">Prompt Template</Label>
              <Link
                to="/settings/prompts"
                className="text-xs text-primary hover:underline"
                onClick={() => onOpenChange(false)}
              >
                Manage Prompts
              </Link>
            </div>
            <Select
              value={selectedPromptId}
              onValueChange={handlePromptChange}
              disabled={loadingDefaults || isJobInProgress || isJobComplete}
            >
              <SelectTrigger id="prompt-select">
                <SelectValue placeholder="Select prompt" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="custom">Custom instructions</SelectItem>
                {prompts.map((prompt) => (
                  <SelectItem
                    key={prompt._id.toString()}
                    value={prompt._id.toString()}
                  >
                    {prompt.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {selectedPrompt?.description && (
              <p className="text-xs text-muted-foreground">
                {selectedPrompt.description}
              </p>
            )}
          </div>

          <div className="grid gap-2">
            <Label htmlFor="recording-notes">
              Notes for this recording (optional)
            </Label>
            <Textarea
              id="recording-notes"
              placeholder="Agenda, name spellings or a question to focus on…"
              value={recordingNotes}
              onChange={(e) => setRecordingNotes(e.target.value)}
              maxLength={4000}
              disabled={isButtonDisabled}
            />
            <p className="text-xs text-muted-foreground">
              Sent with the transcript and saved with this version.
            </p>
          </div>
          <details open={selectedPromptId === "custom"}>
            <summary className="cursor-pointer text-sm font-medium">
              Edit instructions
            </summary>
            <Textarea
              id="prompt"
              aria-label="System prompt"
              placeholder="Leave blank to use the default instructions."
              value={summarizePrompt}
              onChange={(e) => {
                setSummarizePrompt(e.target.value);
                if (selectedPromptId !== "custom") {
                  setSelectedPromptId("custom");
                }
              }}
              className="mt-2 min-h-[160px]"
              disabled={loadingDefaults || isJobInProgress || isJobComplete}
            />
          </details>
        </div>
        <DialogFooter>
          <Button onClick={handleSubmit} disabled={isButtonDisabled}>
            {isJobInProgress && (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            )}
            {isJobComplete && <CheckCircle2 className="mr-2 h-4 w-4" />}
            {isJobFailed && <XCircle className="mr-2 h-4 w-4" />}
            {getButtonText()}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
