import React from 'react';
import { ActivityIndicator, Pressable, Text, View, StyleSheet, ViewStyle, TextStyle } from 'react-native';
import { colors } from '../theme';

interface GradientButtonProps {
  title: string;
  onPress: () => void;
  disabled?: boolean;
  loading?: boolean;
  variant?: 'primary' | 'premium' | 'secondary' | 'outline';
  size?: 'sm' | 'md' | 'lg';
  style?: ViewStyle;
  textStyle?: TextStyle;
  icon?: React.ReactNode;
}

export default function GradientButton({
  title, onPress, disabled = false, loading = false, variant = 'primary', size = 'md',
  style, textStyle, icon,
}: GradientButtonProps) {
  const filled = variant === 'primary' || variant === 'premium';
  const foreground = filled ? '#171407' : colors.text;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityState={{ disabled: disabled || loading, busy: loading }}
      disabled={disabled || loading}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button, { minHeight: size === 'lg' ? 54 : 46,
          backgroundColor: filled ? '#D8B85A' : variant === 'secondary' ? '#242E40' : 'transparent',
          borderColor: filled ? '#D8B85A' : '#596579',
          opacity: disabled || loading ? 0.5 : pressed ? 0.8 : 1 }, style,
      ]}
    >
      {loading ? <ActivityIndicator color={foreground} /> : (
        <View style={styles.content}>
          {icon}
          <Text style={[styles.label, { color: foreground }, textStyle]}>{title}</Text>
        </View>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: { justifyContent: 'center', alignItems: 'center', borderWidth: 1, borderRadius: 12,
    paddingHorizontal: 18, paddingVertical: 12 },
  content: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  label: { fontSize: 15, fontWeight: '700', textAlign: 'center' },
});
