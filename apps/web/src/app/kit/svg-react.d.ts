// twenty-ui icons import svg files with a ?react query, which the Next config
// compiles through @svgr/webpack. Declare the module shape for typecheck.
declare module '*.svg?react' {
  import type { ComponentType, SVGProps } from 'react';

  const Icon: ComponentType<SVGProps<SVGSVGElement>>;
  export default Icon;
}
