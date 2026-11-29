import { ResolvedTheme, useTheme } from '@/theme';
import React, { Component, ErrorInfo, ReactNode, useMemo, useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { recordJsCrash } from '../services/crashReporter';
import { exportDiagnosticBundle } from '../services/exportDiagnostics';

interface CrashFallbackProps {
  readonly error: Error;
  readonly onReset: () => void;
}

function CrashFallbackView({ error, onReset }: CrashFallbackProps): React.JSX.Element {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const [isExporting, setIsExporting] = useState(false);

  const handleExport = async (): Promise<void> => {
    setIsExporting(true);
    try {
      await exportDiagnosticBundle();
    } catch (exportError) {
      const message = exportError instanceof Error ? exportError.message : String(exportError);
      Alert.alert('Export failed', message);
    }
    setIsExporting(false);
  };

  return (
    <SafeAreaView style={styles.container}>
      <ScrollView contentContainerStyle={styles.content}>
        <Text style={styles.title}>Something went wrong</Text>
        <Text style={styles.subtitle}>
          The crash report has been saved on this device. You can export a diagnostic bundle to
          investigate the issue.
        </Text>
        <View style={styles.errorBox}>
          <Text style={styles.errorName} selectable={true}>
            {error.name || 'Error'}
          </Text>
          <Text style={styles.errorMessage} selectable={true}>
            {error.message || 'An unexpected error occurred.'}
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Export diagnostics"
          disabled={isExporting}
          onPress={() => {
            void handleExport();
          }}
          style={({ pressed }) => [
            styles.primaryButton,
            pressed ? styles.buttonPressed : null,
            isExporting ? styles.buttonDisabled : null
          ]}
        >
          <Text style={styles.primaryButtonText}>
            {isExporting ? 'Exporting…' : 'Export diagnostics (.zip)'}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Try again"
          onPress={onReset}
          style={({ pressed }) => [styles.secondaryButton, pressed ? styles.buttonPressed : null]}
        >
          <Text style={styles.secondaryButtonText}>Try again</Text>
        </Pressable>
      </ScrollView>
    </SafeAreaView>
  );
}

const createStyles = (theme: ResolvedTheme) =>
  StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: theme.surfaceSunken
    },
    content: {
      flexGrow: 1,
      justifyContent: 'center',
      padding: 24,
      gap: 16
    },
    title: {
      fontSize: 22,
      fontWeight: '700',
      color: theme.text
    },
    subtitle: {
      fontSize: 14,
      lineHeight: 20,
      color: theme.textMuted
    },
    errorBox: {
      padding: 14,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: theme.border,
      backgroundColor: theme.surface,
      gap: 6
    },
    errorName: {
      fontSize: 13,
      fontWeight: '700',
      color: theme.danger
    },
    errorMessage: {
      fontSize: 13,
      color: theme.text
    },
    primaryButton: {
      paddingVertical: 14,
      paddingHorizontal: 18,
      borderRadius: 10,
      backgroundColor: theme.primary,
      alignItems: 'center'
    },
    primaryButtonText: {
      fontSize: 15,
      fontWeight: '600',
      color: theme.onPrimary
    },
    secondaryButton: {
      paddingVertical: 12,
      paddingHorizontal: 18,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: theme.border,
      backgroundColor: theme.surface,
      alignItems: 'center'
    },
    secondaryButtonText: {
      fontSize: 15,
      fontWeight: '600',
      color: theme.text
    },
    buttonPressed: {
      opacity: 0.75
    },
    buttonDisabled: {
      opacity: 0.5
    }
  });

interface AppErrorBoundaryProps {
  readonly children: ReactNode;
}

interface AppErrorBoundaryState {
  readonly error: Error | null;
}

/**
 * Root React ErrorBoundary. Class syntax is required by React for
 * `getDerivedStateFromError` / `componentDidCatch`; the fallback UI itself is
 * a functional component that reads live tokens from `useTheme()`.
 */
export class AppErrorBoundary extends Component<AppErrorBoundaryProps, AppErrorBoundaryState> {
  state: AppErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): AppErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    recordJsCrash(error, {
      source: 'error_boundary',
      isFatal: true,
      componentStack: info.componentStack ?? undefined
    });
  }

  private readonly handleReset = (): void => {
    this.setState({ error: null });
  };

  render(): ReactNode {
    if (this.state.error !== null) {
      return <CrashFallbackView error={this.state.error} onReset={this.handleReset} />;
    }
    return this.props.children;
  }
}
