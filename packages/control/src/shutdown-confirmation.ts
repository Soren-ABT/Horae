type SubsystemResult = { ok: true } | { ok: false; error: unknown };

export function observeSubsystem(work: Promise<unknown>): Promise<SubsystemResult> {
  return work.then(
    () => ({ ok: true }),
    (error: unknown) => ({ ok: false, error }),
  );
}

export function confirmShutdown(
  unresolved: string[],
  pdf: SubsystemResult,
  attachments: SubsystemResult,
): void {
  const reasons: string[] = [];
  if (unresolved.length) reasons.push('unresolved operation identities ' + unresolved.join(','));
  if (!pdf.ok)
    reasons.push(
      pdf.error instanceof Error ? pdf.error.message : 'PDF process exit is unconfirmed',
    );
  if (!attachments.ok)
    reasons.push(
      attachments.error instanceof Error
        ? attachments.error.message
        : 'Attachment preparation exit is unconfirmed',
    );
  if (reasons.length) throw new Error('STOP_UNCONFIRMED: ' + reasons.join('; '));
}

export async function waitForShutdown<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('STOP_UNCONFIRMED: shutdown deadline exceeded')),
          10_000,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
