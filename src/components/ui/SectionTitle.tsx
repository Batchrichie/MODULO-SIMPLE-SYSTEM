import React from 'react';
import { INK, RULE, FONT_DISPLAY } from '../../theme/tokens';

interface Props {
  children: React.ReactNode;
  sub?: string;
  action?: React.ReactNode;
}

export default function SectionTitle({ children, action }: Props) {
  return (
    <div
      style={{
        marginBottom: 20,
        paddingBottom: 14,
        borderBottom: `1px solid ${RULE}`,
        display: 'flex',
        alignItems: 'flex-end',
        justifyContent: 'space-between',
        gap: 12,
        flexWrap: 'wrap',
      }}
    >
      <div style={{ flex: 1, minWidth: 0 }}>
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
      {action && <div style={{ flexShrink: 0 }}>{action}</div>}
    </div>
  );
}