import React from 'react';
import { INK, RULE, FONT_DISPLAY } from '../../../theme/tokens';

interface Props {
  children: React.ReactNode;
  sub?: string;
}

export default function SectionTitle({ children }: Props) {
  return (
    <div style={{ marginBottom: 20, paddingBottom: 14, borderBottom: `1px solid ${RULE}` }}>
      <h2
        style={{
          margin: 0,
          fontFamily: FONT_DISPLAY,
          fontSize: 22,
          fontWeight: 700,
          color: INK,
          letterSpacing: -0.2,
        }}
      >
        {children}
      </h2>
    </div>
  );
}
