import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import {
  VideoManifestSchema,
  type MaterializedVideo,
  type VideoManifest,
} from '../../contracts/src/video.js';
import { ArtifactStore, type Store } from '../../storage/src/index.js';
import type { ConnectionConfig } from '../../providers/src/types.js';

const RECORD = 'video-input';
const coordinate = (taskId: string, inputVersion: number) => taskId + ':' + inputVersion;
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

export function stageVideoInput(
  store: Store,
  artifacts: Pick<ArtifactStore, 'read'>,
  owner: { id: string; epoch: number },
  raw: unknown,
) {
  const video = VideoManifestSchema.parse(raw);
  if (
    artifacts.read(video.artifactHash).length !== video.size ||
    video.frames.some(({ artifactHash }) => !artifacts.read(artifactHash).length)
  )
    throw new HoraeError('VIDEO_ARTIFACT_INVALID', 'The video input artifacts are unavailable');
  return store.transaction(() => {
    store.assertOwner(owner.id, owner.epoch, Date.now());
    const key = coordinate(video.taskId, video.inputVersion);
    const existing = store.getRecord<VideoManifest>(RECORD, key);
    if (existing && canonicalJson(existing) === canonicalJson(video)) return existing;
    const task = store.getRecord<Task>('task', video.taskId);
    if (
      (task?.inputVersion ?? 0) + 1 !== video.inputVersion ||
      (task && ['CANCELLED', 'ACCEPTED'].includes(task.status))
    )
      throw new HoraeError(
        'VIDEO_INPUT_VERSION_CHANGED',
        'Attach a video to the next input of this session',
      );
    if (existing)
      throw new HoraeError(
        'VIDEO_INPUT_CONFLICT',
        'Another video is already attached to this input version',
      );
    store.putRecord(RECORD, key, video);
    store.appendEvent({
      taskId: video.taskId,
      type: 'VideoInputStaged',
      payload: {
        inputVersion: video.inputVersion,
        artifactHash: video.artifactHash,
        frameCount: video.frames.length,
      },
    });
    return video;
  });
}

export function videoForPrompt(
  store: Pick<Store, 'getRecord'>,
  task: Task,
  promptHash: string,
): VideoManifest | undefined {
  const value = store.getRecord(RECORD, coordinate(task.id, task.inputVersion));
  if (!value) return undefined;
  const video = VideoManifestSchema.parse(value);
  return video.promptHash === promptHash ? video : undefined;
}

export function materializeVideo(
  artifacts: Pick<ArtifactStore, 'read'>,
  config: ConnectionConfig,
  video: VideoManifest,
): MaterializedVideo {
  const data = (artifactHash: string) => {
    const bytes = artifacts.read(artifactHash);
    if (hash(bytes) !== artifactHash) throw new Error('VIDEO_ARTIFACT_CHANGED');
    return bytes.toString('base64');
  };
  const native = config.provider === 'google' && config.model.toLowerCase().includes('gemini');
  if (native && video.strategy !== 'frames')
    return { manifest: video, data: data(video.artifactHash) };
  if (video.strategy === 'native' || !video.frames.length || config.backend?.kind === 'copilot')
    throw new HoraeError(
      'MODEL_VIDEO_UNSUPPORTED',
      'The model needs timestamped frames for this video',
    );
  return {
    manifest: video,
    frames: video.frames.map((frame) => ({ ...frame, data: data(frame.artifactHash) })),
  };
}

export function readVideoForExecution(
  dataDir: string,
  config: ConnectionConfig,
  video: VideoManifest,
) {
  const artifacts = new ArtifactStore(dataDir, { readOnly: true });
  try {
    return materializeVideo(artifacts, config, video);
  } finally {
    artifacts.close();
  }
}
