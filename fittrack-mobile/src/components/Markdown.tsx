// Shows a coach reply as formatted text. Parsing is in services/markdown.ts.
import React, { useMemo } from 'react';
import { View, Text, Linking, Platform, type TextStyle } from 'react-native';
import { Fonts } from '../theme/fonts';
import type { ThemeColors } from '../theme/colors';
import { parseMarkdown, type Block, type Span } from '../services/markdown';

const MONO = Platform.OS === 'ios' ? 'Menlo' : 'monospace';

interface Look {
  colors: ThemeColors;
  text: TextStyle;
}

export function Markdown({ text, colors, small = false }: { text: string; colors: ThemeColors; small?: boolean }) {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  const look: Look = {
    colors,
    text: small
      ? { fontFamily: Fonts.sans, fontSize: 12.5, lineHeight: 19, color: colors.mutedStrong }
      : { fontFamily: Fonts.sans, fontSize: 15, lineHeight: 23, color: colors.ink },
  };
  return <Blocks blocks={blocks} look={look} gap={small ? 8 : 12} />;
}

function Blocks({ blocks, look, gap }: { blocks: Block[]; look: Look; gap: number }) {
  return (
    <View style={{ gap }}>
      {blocks.map((block, i) => <BlockView key={i} block={block} look={look} first={i === 0} />)}
    </View>
  );
}

function BlockView({ block, look, first }: { block: Block; look: Look; first: boolean }) {
  const { colors, text } = look;
  switch (block.type) {
    case 'paragraph':
      return <Spans spans={block.spans} look={look} />;

    case 'heading': {
      const size = (text.fontSize ?? 15) + (block.level === 1 ? 4 : block.level === 2 ? 2.5 : 1);
      return (
        <View accessible accessibilityRole="header" style={{ marginTop: first ? 0 : 6 }}>
          <Spans spans={block.spans} look={look} strong style={{ fontSize: size, lineHeight: size * 1.35, color: colors.ink }} />
        </View>
      );
    }

    case 'list':
      return (
        <View style={{ gap: 7 }}>
          {block.items.map((item, i) => (
            <View key={i} style={{ flexDirection: 'row', paddingLeft: Math.min(item.depth, 3) * 18 }}>
              {item.number === null ? (
                <View style={{ width: 18, height: text.lineHeight, justifyContent: 'center' }}>
                  <View style={{ width: 5, height: 5, borderRadius: 3, backgroundColor: item.depth === 0 ? colors.signal : colors.mutedForeground }} />
                </View>
              ) : (
                <Text style={[text, { minWidth: 24, paddingRight: 6, fontFamily: Fonts.sansSemiBold, color: colors.signalText }]}>{item.number}.</Text>
              )}
              <View style={{ flex: 1 }}><Spans spans={item.spans} look={look} /></View>
            </View>
          ))}
        </View>
      );

    case 'quote':
      return (
        <View style={{ borderLeftWidth: 3, borderLeftColor: colors.signal, paddingLeft: 13, paddingVertical: 2 }}>
          <Blocks blocks={block.blocks} look={{ colors, text: { ...text, color: colors.mutedStrong } }} gap={8} />
        </View>
      );

    case 'code':
      return (
        <View style={{ backgroundColor: colors.surfaceInset, borderRadius: 12, padding: 13 }}>
          <Text selectable style={{ fontFamily: MONO, fontSize: 12.5, lineHeight: 19, color: colors.ink }}>{block.text}</Text>
        </View>
      );

    case 'rule':
      return <View style={{ height: 1, backgroundColor: colors.trackMuted, marginVertical: 4 }} />;

    case 'table':
      return <Table header={block.header} rows={block.rows} look={look} />;
  }
}

/**
 * A phone is too narrow for real columns. Two columns become label and value on
 * one line; more become a card per row, titled by the first column, with the
 * other column names as labels.
 */
function Table({ header, rows, look }: { header: Span[][]; rows: Span[][][]; look: Look }) {
  const { colors, text } = look;
  const columns = Math.max(header.length, ...rows.map((row) => row.length));
  const cell: Look = { colors, text: { ...text, fontSize: (text.fontSize ?? 15) - 1, lineHeight: (text.lineHeight ?? 23) - 2 } };
  const label: TextStyle = { fontFamily: Fonts.sansMedium, fontSize: 11.5, lineHeight: 17, color: colors.mutedForeground };
  const box = { backgroundColor: colors.surface, borderRadius: 14, borderWidth: 1, borderColor: colors.hairline } as const;
  const line = { borderTopWidth: 1, borderTopColor: colors.hairline } as const;

  if (columns <= 2) {
    const titled = header.some((spans) => spans.length > 0);
    return (
      <View style={[box, { paddingHorizontal: 14 }]}>
        {titled && (
          <View style={{ flexDirection: 'row', gap: 14, paddingVertical: 9 }}>
            {header.map((spans, i) => (
              <View key={i} style={{ flex: 1 }}><Spans spans={spans} look={{ colors, text: label }} style={i > 0 && { textAlign: 'right' }} /></View>
            ))}
          </View>
        )}
        {rows.map((row, r) => (
          <View key={r} style={[{ flexDirection: 'row', gap: 14, paddingVertical: 10 }, (titled || r > 0) && line]}>
            {row.map((spans, i) => (
              <View key={i} style={{ flex: 1 }}><Spans spans={spans} look={cell} strong={i > 0} style={i > 0 && { textAlign: 'right' }} /></View>
            ))}
          </View>
        ))}
      </View>
    );
  }

  // Only the header has arrived so far, or there is nothing under it.
  if (rows.length === 0) {
    return <Spans spans={header.flatMap((spans, i) => (i > 0 ? [{ text: ' · ' }, ...spans] : spans))} look={{ colors, text: label }} />;
  }

  return (
    <View style={{ gap: 8 }}>
      {rows.map(([title, ...values], r) => (
        <View key={r} style={[box, { padding: 14, gap: 6 }]}>
          {title.length > 0 && <Spans spans={title} look={cell} strong />}
          {values.map((spans, i) => spans.length > 0 && (
            <View key={i} style={{ flexDirection: 'row', gap: 12 }}>
              {(header[i + 1]?.length ?? 0) > 0 && (
                <View style={{ width: '34%', paddingTop: 2 }}><Spans spans={header[i + 1]} look={{ colors, text: label }} /></View>
              )}
              <View style={{ flex: 1 }}><Spans spans={spans} look={cell} /></View>
            </View>
          ))}
        </View>
      ))}
    </View>
  );
}

function Spans({ spans, look, strong = false, style }: { spans: Span[]; look: Look; strong?: boolean; style?: TextStyle | false }) {
  const { colors, text } = look;
  return (
    <Text selectable style={[text, strong && { fontFamily: Fonts.sansSemiBold }, style]}>
      {spans.map((span, i) => {
        const { href } = span;
        // Each weight and slant is its own font file, so fontWeight and fontStyle do nothing here.
        const bold = span.bold || strong;
        const fontFamily = span.code ? MONO
          : span.italic ? (bold ? Fonts.sansSemiBoldItalic : Fonts.sansItalic)
          : bold ? Fonts.sansSemiBold
          : undefined;
        return (
          <Text
            key={i}
            onPress={href ? () => { Linking.openURL(href).catch(() => {}); } : undefined}
            accessibilityRole={href ? 'link' : undefined}
            style={[
              fontFamily !== undefined && { fontFamily },
              span.code && { fontSize: (text.fontSize ?? 15) - 1.5, backgroundColor: colors.surfaceInset },
              span.strike && { textDecorationLine: 'line-through' },
              href !== undefined && { color: colors.signalText, textDecorationLine: 'underline' },
            ]}
          >
            {span.text}
          </Text>
        );
      })}
    </Text>
  );
}
