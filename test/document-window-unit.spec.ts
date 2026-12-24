import { expect, test } from '@playwright/test';
import { sumAnswers, unsavedTitleFor, windowTypeOf } from '../src/main/window-logic';

/** A document in a window of its own (/popout/document). */

test('its address is a window of its own kind, with a locale in front as well', () => {
  expect(windowTypeOf('/popout/document')).toBe('document');
  expect(windowTypeOf('/de/popout/document')).toBe('document');
  expect(windowTypeOf('/zh-TW/popout/document')).toBe('document');
  expect(windowTypeOf('/popout/documents')).toBe('main');
  expect(windowTypeOf('/files/popout/document')).toBe('main');
  expect(windowTypeOf('/popout/compose')).toBe('composer');
});

const text = { unsavedTitle: 'A draft could not be saved', unsavedDocuments: 'Not confirmed as saved: {names}' };

test('the question before closing names the documents, unless a draft is lost as well', () => {
  expect(unsavedTitleFor(text, sumAnswers([{ failed: 1, documents: ['Budget.xlsx'] }]))).toBe('Not confirmed as saved: Budget.xlsx');
  expect(unsavedTitleFor(text, sumAnswers([{ failed: 1, documents: ['A.docx'] }, { failed: 1, documents: ['B.docx'] }]))).toBe('Not confirmed as saved: A.docx, B.docx');
  expect(unsavedTitleFor(text, sumAnswers([{ failed: 2, documents: ['A.docx'] }]))).toBe('A draft could not be saved');
  expect(unsavedTitleFor(text, sumAnswers([{ failed: 1 }]))).toBe('A draft could not be saved');
});

test('takes nothing but lines of text for a name', () => {
  expect(sumAnswers([{ failed: 1, documents: [{ evil: true }, 'x'.repeat(5000)] as never }]).documents).toEqual(['x'.repeat(200)]);
  expect(sumAnswers([{ failed: 1, documents: 'no list' as never }]).documents).toEqual([]);
});
