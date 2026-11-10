import { PipelineBoard } from '../../components/PipelineBoard.tsx';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

export default function PipelinePage() {
  return (
    <main id="main" className="bc-page bc-stack bc-step-enter">
      <div className="bc-row" style={{ justifyContent: 'space-between' }}>
        <h1>
          <Text size="xl" weight="semibold">
            Pipeline
          </Text>
        </h1>
      </div>
      <PipelineBoard />
    </main>
  );
}
