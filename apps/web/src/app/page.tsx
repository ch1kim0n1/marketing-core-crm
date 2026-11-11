import { ChooseStep } from '../components/ChooseStep.tsx';
import { ResumeImportCard } from '../components/import/ResumeCard.tsx';
import { SetupCard } from '../components/setup/SetupCard.tsx';

export default function HomePage() {
  return (
    <>
      <ResumeImportCard />
      <SetupCard />
      <div id="guided-import">
        <ChooseStep />
      </div>
    </>
  );
}
