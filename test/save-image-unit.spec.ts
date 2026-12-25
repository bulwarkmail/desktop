import { expect, test } from '@playwright/test';
import { imageDownload } from '../src/main/menu-text';

/** Save image in the right-click menu: what a download it started is saved as. */

const picked = 'https://pictures.example/photo';
const anyHost = () => true;

test('an image that comes from another address than the picked one is still saved as an image', () => {
  const chain = [picked, 'https://cdn.example/files/1'];
  expect(imageDownload({ chain, name: 'photo.exe', mimeType: 'image/png' }, new Set([picked]), anyHost)).toEqual({ name: 'photo.png' });
  expect(imageDownload({ chain, name: 'photo.exe', mimeType: 'application/x-msdownload' }, new Set([picked]), anyHost)).toEqual({ name: null });
});

test('every address on the way has to be one the page may fetch from', () => {
  const chain = [picked, 'https://intranet.example/logo', 'https://cdn.example/files/1'];
  const mayFetch = (url: string) => new URL(url).host !== 'intranet.example';
  expect(imageDownload({ chain, name: 'logo.png', mimeType: 'image/png' }, new Set([picked]), mayFetch)).toEqual({ name: null });
});

test('a download of the page\'s own is left alone, and a pick counts once', () => {
  const pending = new Set([picked]);
  expect(imageDownload({ chain: ['https://mail.example/report.pdf'], name: 'report.pdf', mimeType: 'application/pdf' }, pending, anyHost)).toBeNull();
  const download = { chain: [picked], name: 'photo.png', mimeType: 'image/png' };
  expect(imageDownload(download, pending, anyHost)).toEqual({ name: 'photo.png' });
  expect(imageDownload(download, pending, anyHost)).toBeNull();
});
