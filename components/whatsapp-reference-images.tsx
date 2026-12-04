"use client";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/client-api";

type ReferenceImage = {
  id: string;
  name: string;
  whenToUse: string;
  mimetype: string;
  size: number;
};

const maxBytes = 3_000_000;

function fileUrl(id: string) {
  return `/api/whatsapp/reference-images/${encodeURIComponent(id)}/file`;
}

function readBase64(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () =>
      resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
    reader.onerror = () => reject(new Error("Could not read the file."));
    reader.readAsDataURL(file);
  });
}

function ImageRow({
  image,
  onChanged,
  onDeleted,
}: {
  image: ReferenceImage;
  onChanged: (image: ReferenceImage) => void;
  onDeleted: () => void;
}) {
  const [name, setName] = useState(image.name);
  const [whenToUse, setWhenToUse] = useState(image.whenToUse);
  const [busy, setBusy] = useState(false);
  const dirty = name !== image.name || whenToUse !== image.whenToUse;
  async function save() {
    setBusy(true);
    try {
      onChanged(
        await api<ReferenceImage>(
          `/api/whatsapp/reference-images/${image.id}`,
          { method: "PATCH", body: JSON.stringify({ name, whenToUse }) },
        ),
      );
      toast.success("Image updated.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }
  async function remove() {
    if (
      !window.confirm(`Delete "${image.name}"? The agent will stop sending it.`)
    )
      return;
    setBusy(true);
    try {
      await api(`/api/whatsapp/reference-images/${image.id}`, {
        method: "DELETE",
      });
      onDeleted();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
      setBusy(false);
    }
  }
  return (
    <li className="grid gap-3 rounded-md border p-3 sm:grid-cols-[7rem_minmax(0,1fr)]">
      <a href={fileUrl(image.id)} target="_blank" rel="noreferrer">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={fileUrl(image.id)}
          alt={image.name}
          className="max-h-40 w-28 rounded border bg-muted/40 object-contain"
        />
      </a>
      <div className="grid gap-2">
        <label className="grid gap-1 text-sm">
          Name
          <Input
            value={name}
            maxLength={80}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <label className="grid gap-1 text-sm">
          When to send it
          <Textarea
            value={whenToUse}
            rows={2}
            maxLength={1000}
            onChange={(event) => setWhenToUse(event.target.value)}
          />
        </label>
        <div className="flex gap-2">
          <Button
            type="button"
            size="sm"
            disabled={busy || !dirty}
            onClick={save}
          >
            Save
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={remove}
          >
            Delete
          </Button>
        </div>
      </div>
    </li>
  );
}

/** Owner images the WhatsApp agent may attach to a reply. */
export function WhatsAppReferenceImages({
  automationId,
}: {
  automationId: string | null;
}) {
  const [images, setImages] = useState<ReferenceImage[] | null>(null);
  const [name, setName] = useState("");
  const [whenToUse, setWhenToUse] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!automationId) return;
    let cancelled = false;
    api<ReferenceImage[]>(
      `/api/automations/${automationId}/whatsapp/reference-images`,
    )
      .then((rows) => !cancelled && setImages(rows))
      .catch(() => !cancelled && setImages([]));
    return () => {
      cancelled = true;
    };
  }, [automationId]);

  if (!automationId)
    return (
      <p className="text-xs text-muted-foreground">
        Save the automation first to add reference images.
      </p>
    );

  async function upload() {
    if (!file) return;
    if (file.size > maxBytes) {
      toast.error("Use an image of at most 3 MB.");
      return;
    }
    setBusy(true);
    try {
      const created = await api<ReferenceImage>(
        `/api/automations/${automationId}/whatsapp/reference-images`,
        {
          method: "POST",
          body: JSON.stringify({
            name,
            whenToUse,
            dataBase64: await readBase64(file),
          }),
        },
      );
      setImages((current) => [...(current ?? []), created]);
      setName("");
      setWhenToUse("");
      setFile(null);
      if (input.current) input.current.value = "";
      toast.success("Image added. The agent can send it from the next reply.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid max-w-3xl gap-4">
      {images === null ? (
        <p className="text-xs text-muted-foreground">Loading images…</p>
      ) : images.length ? (
        <ul className="grid gap-3">
          {images.map((image) => (
            <ImageRow
              key={image.id}
              image={image}
              onChanged={(next) =>
                setImages((current) =>
                  (current ?? []).map((item) =>
                    item.id === next.id ? next : item,
                  ),
                )
              }
              onDeleted={() =>
                setImages((current) =>
                  (current ?? []).filter((item) => item.id !== image.id),
                )
              }
            />
          ))}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">
          No images yet. Add screenshots or diagrams the agent can attach when a
          customer needs to see where something is.
        </p>
      )}
      <div className="grid gap-2 rounded-md border border-dashed p-3">
        <p className="text-sm font-medium">Add an image</p>
        <input
          ref={input}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          className="text-sm"
          onChange={(event) => setFile(event.target.files?.[0] ?? null)}
        />
        <label className="grid gap-1 text-sm">
          Name
          <Input
            value={name}
            maxLength={80}
            placeholder="Where to find the settings page"
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <label className="grid gap-1 text-sm">
          When to send it
          <Textarea
            value={whenToUse}
            rows={2}
            maxLength={1000}
            placeholder="When someone asks how to change their account settings."
            onChange={(event) => setWhenToUse(event.target.value)}
          />
        </label>
        <div>
          <Button
            type="button"
            disabled={
              busy || !file || !name.trim() || whenToUse.trim().length < 10
            }
            onClick={upload}
          >
            {busy ? "Uploading…" : "Add image"}
          </Button>
        </div>
      </div>
      <p className="text-xs text-muted-foreground">
        The agent only sends these images, one per reply at most, with its reply
        as the caption. Replies with an image follow the same approval rules as
        text.
      </p>
    </div>
  );
}
