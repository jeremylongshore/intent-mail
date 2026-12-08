import { Children, type ComponentProps } from 'react';
import { Text } from 'ink';
import { terminalText } from '../../security/untrusted-content.js';

/** Escape data before Ink creates its own trusted formatting sequences. */
export function SafeText({ children, ...props }: ComponentProps<typeof Text>) {
  return <Text {...props}>{Children.map(children, child => typeof child === 'string' ? terminalText(child) : child)}</Text>;
}
