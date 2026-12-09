import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Bell,
  CheckCircle2,
  Droplets,
  Receipt,
  Loader2,
  AlertCircle,
} from "lucide-react";

type GuestRequestType = "waiter_call" | "water_cutlery" | "bill_request";

interface QrServiceRequestButtonProps {
  token: string;
  orderId?: string | null;
  tableLabel?: string | null;
  buttonClassName?: string;
}

const REQUEST_OPTIONS: Array<{
  type: GuestRequestType;
  label: string;
  description: string;
  icon: typeof Bell;
  testId: string;
}> = [
  {
    type: "waiter_call",
    label: "Call Waiter",
    description: "Ask a server to come to your table",
    icon: Bell,
    testId: "button-qr-request-waiter",
  },
  {
    type: "water_cutlery",
    label: "Request Water & Cutlery",
    description: "Need water, napkins, or extra utensils",
    icon: Droplets,
    testId: "button-qr-request-water",
  },
  {
    type: "bill_request",
    label: "Request Bill",
    description: "Ask your server to bring the check",
    icon: Receipt,
    testId: "button-qr-request-bill",
  },
];

export function QrServiceRequestButton({
  token,
  orderId = null,
  tableLabel = null,
  buttonClassName = "fixed bottom-4 left-4 z-40 shadow-lg border bg-background/95 backdrop-blur hover:bg-background",
}: QrServiceRequestButtonProps) {
  const [open, setOpen] = useState(false);
  const [notes, setNotes] = useState("");
  const [lastSuccessType, setLastSuccessType] = useState<GuestRequestType | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const submitMutation = useMutation({
    mutationFn: async (requestType: GuestRequestType) => {
      const res = await fetch(`/api/public/qr/${encodeURIComponent(token)}/service-requests`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          requestType,
          orderId,
          notes: notes.trim() || null,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(body.error || body.message || "Unable to send service request");
      }
      return { requestType, body };
    },
    onSuccess: ({ requestType }) => {
      setErrorMessage(null);
      setLastSuccessType(requestType);
      setNotes("");
    },
    onError: (err: Error) => {
      setLastSuccessType(null);
      setErrorMessage(err.message);
    },
  });

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) {
      setErrorMessage(null);
      setLastSuccessType(null);
    }
  };

  return (
    <>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        className={buttonClassName}
        onClick={() => handleOpenChange(true)}
        data-testid="button-qr-service-request"
      >
        <Bell className="h-4 w-4 mr-1.5 text-primary" />
        Call Waiter
      </Button>

      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Table Service</DialogTitle>
            <DialogDescription>
              {tableLabel ? `${tableLabel} — ` : ""}
              Let our staff know how we can help.
            </DialogDescription>
          </DialogHeader>

          {lastSuccessType ? (
            <div
              className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-4 space-y-3 text-center"
              data-testid="qr-service-request-success"
            >
              <CheckCircle2 className="h-8 w-8 text-emerald-600 mx-auto" />
              <div>
                <p className="font-semibold text-sm">Request Sent</p>
                <p className="text-xs text-muted-foreground mt-1">
                  {REQUEST_OPTIONS.find((o) => o.type === lastSuccessType)?.label} has been sent to
                  our floor team.
                </p>
              </div>
              <div className="flex gap-2 justify-center">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setLastSuccessType(null)}
                >
                  Send Another
                </Button>
                <Button type="button" size="sm" onClick={() => handleOpenChange(false)}>
                  Done
                </Button>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              {errorMessage && (
                <div
                  className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 flex items-start gap-2 text-xs text-destructive"
                  data-testid="qr-service-request-error"
                >
                  <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                  <span>{errorMessage}</span>
                </div>
              )}

              <Input
                placeholder="Optional note (e.g., 2 glasses of water, extra napkins)"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                disabled={submitMutation.isPending}
                data-testid="input-qr-request-notes"
              />

              <div className="grid gap-2">
                {REQUEST_OPTIONS.map((option) => {
                  const Icon = option.icon;
                  return (
                    <Button
                      key={option.type}
                      type="button"
                      variant="outline"
                      className="h-auto justify-start gap-3 p-3 text-left"
                      disabled={submitMutation.isPending}
                      onClick={() => submitMutation.mutate(option.type)}
                      data-testid={option.testId}
                    >
                      {submitMutation.isPending && submitMutation.variables === option.type ? (
                        <Loader2 className="h-5 w-5 animate-spin text-primary shrink-0" />
                      ) : (
                        <Icon className="h-5 w-5 text-primary shrink-0" />
                      )}
                      <div>
                        <p className="font-medium text-sm">{option.label}</p>
                        <p className="text-xs text-muted-foreground font-normal">
                          {option.description}
                        </p>
                      </div>
                    </Button>
                  );
                })}
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
