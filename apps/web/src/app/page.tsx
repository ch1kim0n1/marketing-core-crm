import { ChooseStep } from '../components/ChooseStep.tsx';
import { ResumeImportCard } from '../components/import/ResumeCard.tsx';

export default function HomePage() {
  return (
    <>
      <ResumeImportCard />
      <ChooseStep />
    </>
  );
}
