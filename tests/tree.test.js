import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFolderBreadcrumbs,
  buildIndentedFolderTree,
  canMoveFolder,
  ROOT_FOLDER_ID,
} from '../src/db.js';

const sampleFolders = [
  { id: 'f_hanon', name: '英語のハノン上級', parentId: null },
  { id: 'f_u10', name: 'Unit 10', parentId: 'f_hanon' },
  { id: 'f_u2', name: 'Unit 2', parentId: 'f_hanon' },
  { id: 'f_u2_a', name: 'Drill A', parentId: 'f_u2' },
  { id: 'f_test', name: 'テスト英語トレーニング', parentId: null },
];

test('buildIndentedFolderTree flattens nested hierarchy in natural order with accurate depths', () => {
  const tree = buildIndentedFolderTree(sampleFolders);
  assert.deepEqual(
    tree.map((n) => `${'  '.repeat(n.depth)}${n.folder.name}`),
    [
      'テスト英語トレーニング',
      '英語のハノン上級',
      '  Unit 2',
      '    Drill A',
      '  Unit 10',
    ]
  );
});

test('canMoveFolder prevents cycles, self-moves, and no-op moves while allowing valid moves', () => {
  // Cannot move folder into itself
  assert.equal(canMoveFolder(sampleFolders, 'f_hanon', 'f_hanon'), false);
  // Cannot move parent into its own child or grandchild (cycle prevention)
  assert.equal(canMoveFolder(sampleFolders, 'f_hanon', 'f_u2'), false);
  assert.equal(canMoveFolder(sampleFolders, 'f_hanon', 'f_u2_a'), false);
  // Cannot move folder to its existing parent (no-op)
  assert.equal(canMoveFolder(sampleFolders, 'f_u2', 'f_hanon'), false);
  assert.equal(canMoveFolder(sampleFolders, 'f_hanon', null), false);
  assert.equal(canMoveFolder(sampleFolders, 'f_hanon', ROOT_FOLDER_ID), false);

  // Valid: move subfolder up to root
  assert.equal(canMoveFolder(sampleFolders, 'f_u2', null), true);
  assert.equal(canMoveFolder(sampleFolders, 'f_u2', ROOT_FOLDER_ID), true);
  // Valid: move sibling folder under another root folder
  assert.equal(canMoveFolder(sampleFolders, 'f_test', 'f_hanon'), true);
  // Valid: move Unit 10 under Unit 2
  assert.equal(canMoveFolder(sampleFolders, 'f_u10', 'f_u2'), true);
});

test('buildFolderBreadcrumbs returns ordered root-to-leaf path', () => {
  const crumbs = buildFolderBreadcrumbs(sampleFolders, 'f_u2_a');
  assert.deepEqual(
    crumbs.map((c) => c.name),
    ['英語のハノン上級', 'Unit 2', 'Drill A']
  );
});

test('Issue #3: canMoveFolder rejects non-existent target parent folder', () => {
  assert.equal(canMoveFolder(sampleFolders, 'f_test', 'nonexistent_folder'), false);
});

