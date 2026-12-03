import type { AppController } from './app.js';
type Ports = Pick<AppController, 'artifactGeneration' | 'perform' | 'setArtifact'>;
export function createAppArtifactRead({
  artifactGeneration,
  perform,
  setArtifact,
}: Ports): (hash: string) => void {
  const openArtifact = (hash: string) => {
    const version = ++artifactGeneration.current;
    void perform('artifact:' + hash, async () => {
      const value = await window.horae.getArtifact(hash);
      if (version === artifactGeneration.current) setArtifact(value);
    });
  };
  return openArtifact;
}
