export interface CompletionNotificationPayload {
  uid: string;
  jobId: string;
  title: string;
  body: string;
}

export const buildCompletionNotification = (jobId: string): CompletionNotificationPayload => ({
  uid: '',
  jobId,
  title: 'Your transcription is ready',
  body: 'Open the app to view the completed transcription.',
});