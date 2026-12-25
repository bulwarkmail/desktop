import { expect, test } from '@playwright/test';
import { vCardFromProperties } from '../src/main/import-books';

/** Contacts of a Thunderbird before 102, which kept single properties and no whole card. No Electron. */

const linesOf = (properties: Record<string, string>) => vCardFromProperties(new Map(Object.entries(properties)))?.split('\r\n') ?? [];

test('an older contact arrives with its addresses, birthday, websites, nickname, department, fax and pager', () => {
  const lines = linesOf({
    DisplayName: 'Anna Example',
    NickName: 'Anni',
    Company: 'Example; Sons',
    Department: 'Sales',
    FaxNumber: '+49 30 1',
    PagerNumber: '+49 30 2',
    WebPage1: 'https://work.example',
    WebPage2: 'https://home.example',
    HomeAddress: 'Main Street 1',
    HomeAddress2: 'Apartment 2',
    HomeCity: 'Berlin',
    HomeState: 'BE',
    HomeZipCode: '10115',
    HomeCountry: 'Germany',
    WorkCity: 'Hamburg',
    BirthYear: '1985',
    BirthMonth: '4',
    BirthDay: '12',
  });
  for (const line of [
    'NICKNAME:Anni',
    'ORG:Example\\; Sons;Sales',
    'TEL;TYPE=fax:+49 30 1',
    'TEL;TYPE=pager:+49 30 2',
    'URL;TYPE=work:https://work.example',
    'URL;TYPE=home:https://home.example',
    'ADR;TYPE=home:;;Main Street 1\\, Apartment 2;Berlin;BE;10115;Germany',
    'ADR;TYPE=work:;;;Hamburg;;;',
    'BDAY:1985-04-12',
  ]) expect(lines).toContain(line);
});

test('a birthday with parts missing keeps the rest, and one that is no date is left out', () => {
  const birthday = (properties: Record<string, string>) => linesOf({ DisplayName: 'Anna', ...properties }).find((line) => line.startsWith('BDAY'));
  expect(birthday({ BirthMonth: '04', BirthDay: '12' })).toBe('BDAY:--04-12');
  expect(birthday({ BirthYear: '1985' })).toBe('BDAY:1985');
  expect(birthday({ BirthYear: '1985', BirthMonth: '4' })).toBe('BDAY:1985-04');
  expect(birthday({ BirthYear: '', BirthMonth: '13', BirthDay: '0' })).toBeUndefined();
  expect(birthday({ BirthDay: '12' })).toBeUndefined();
});

test('a contact that is only a company goes by its name', () => {
  expect(linesOf({ Company: 'Example Ltd', WorkPhone: '+49 30 1' })).toEqual(['BEGIN:VCARD', 'VERSION:3.0', 'FN:Example Ltd', 'N:;;;;', 'TEL;TYPE=work:+49 30 1', 'ORG:Example Ltd', 'END:VCARD']);
});

test('an empty field leaves no line behind', () => {
  expect(linesOf({ DisplayName: 'Anna', HomeCity: '', Company: '', Department: '' })).toEqual(['BEGIN:VCARD', 'VERSION:3.0', 'FN:Anna', 'N:;;;;', 'END:VCARD']);
});
