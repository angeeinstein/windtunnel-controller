/* A log (an update, a flash, a node's console): follows new lines while the reader is at its
   end, stays put when scrolled up, and can be copied as a whole (to send it to someone). */
import { useState } from 'react';
import { copyText, useFollowLog } from '../lib/hooks';
import { toast } from './overlay-store';

export function LogBox({ text, height, testId }: { text: string; height?: number; testId?: string }) {
  const { ref, onScroll } = useFollowLog<HTMLDivElement>(text.length);
  const [copied, setCopied] = useState(false);
  const copy = () =>
    copyText(text).then(
      () => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      },
      () => toast('The log could not be copied: select it and copy it by hand.', 'err'),
    );
  return (
    <div className="logbox">
      <div className="log" ref={ref} onScroll={onScroll} style={height ? { height } : undefined} data-testid={testId}>
        {text}
      </div>
      <button className="btn sm logcopy" onClick={copy} disabled={!text}>
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}
