import type { AppController } from './app.js';
type Ports = Pick<AppController, 'setScreen' | 'perform' | 'setLibrarySeeds'>;
export function createAppLibraryImport({ setScreen, perform, setLibrarySeeds }: Ports): () => void {
  const importLibrary = () => {
    setScreen('library');
    void perform(
      'library-import',
      async () => {
        const imported = await window.horae.importKnowledgeCollection();
        if (imported)
          setLibrarySeeds((old) => [
            imported,
            ...old.filter((item) => item.generationHash !== imported.generationHash),
          ]);
      },
      'screen:library',
    );
  };
  return importLibrary;
}
