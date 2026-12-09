import { type Page } from '@playwright/test';
import { test, expect } from './fixtures';

async function settled(page: Page) {
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}
// Mesma projeção da vista de planta usada em visual-editor.spec.ts, para uma sala de 10 x 8 m.
async function floorPoint(page: Page, x: number, z: number, height = 0) {
  await settled(page);
  const box = await page.locator('.visual-queue-editor canvas').boundingBox();
  if (!box) throw new Error('Canvas ausente');
  const tan = Math.tan(21 * Math.PI / 180);
  const distance = Math.max(9.2 / (2 * tan), 11.2 / (2 * tan * box.width / box.height)) * 1.2;
  const scale = box.height / (2 * (distance - height) * tan);
  return { x: box.x + box.width / 2 + (x - 5) * scale, y: box.y + box.height / 2 + (z - 4) * scale };
}
async function click(page: Page, x: number, z: number, height = 0) {
  const p = await floorPoint(page, x, z, height);
  await page.mouse.click(p.x, p.y); await settled(page);
}
async function drag(page: Page, from: [number, number, number?], to: [number, number, number?]) {
  const a = await floorPoint(page, from[0], from[1], from[2] ?? 0);
  const b = await floorPoint(page, to[0], to[1], to[2] ?? 0);
  await page.mouse.move(a.x, a.y); await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps: 12 }); await page.mouse.up(); await settled(page);
}
async function save(page: Page, name: string) {
  await page.getByRole('button', { name: 'Nomear e salvar', exact: true }).click();
  await page.getByLabel('Nome do projeto', { exact: true }).fill(name);
  const response = page.waitForResponse((r) => r.url().endsWith('/api/projects') && r.request().method() === 'POST');
  await page.getByRole('button', { name: 'Salvar projeto', exact: true }).click();
  const saved = await response; expect(saved.status(), await saved.text()).toBe(201);
  return (await saved.json()).scene;
}

test.beforeEach(async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop', 'Arraste com mouse e atalhos de teclado são do desktop.');
  await page.addInitScript(() => Object.defineProperty(Navigator.prototype, 'xr', { configurable: true, value: undefined }));
  await page.goto('/projects/new');
  await page.getByLabel('Largura medida em metros').fill('10');
  await page.getByLabel('Profundidade medida em metros').fill('8');
  await page.getByRole('button', { name: 'Montar no canvas', exact: true }).click();
  await expect(page.getByLabel('Editor visual da fila')).toBeVisible();
  await page.getByRole('button', { name: 'Planta', exact: true }).click();
  await page.getByRole('button', { name: 'Editar', exact: true }).click();
});

test('poste segue o mouse ao arrastar, atalhos movem e apagam', async ({ page }) => {
  const errors: string[] = []; page.on('pageerror', (error) => errors.push(error.message));
  await page.getByRole('button', { name: 'Selecionar ou arrastar poste para a planta' }).click();
  await click(page, 2, 2);
  await expect(page.locator('.queue-message')).toHaveText('Poste adicionado.');

  // Clique sem arrastar só seleciona: nada se move e nenhum poste novo aparece.
  const history = await page.locator('.undo-redo-count').textContent();
  await click(page, 2, 2, 0.475);
  expect(await page.locator('.undo-redo-count').textContent()).toBe(history);

  // Três arrastes seguidos: todos precisam pegar.
  await drag(page, [2, 2, 0.475], [4, 3, 0.475]);
  await expect(page.locator('.queue-message')).toHaveText('Poste movido.');
  await drag(page, [4, 3, 0.475], [6, 2.5, 0.475]);
  await drag(page, [6, 2.5, 0.475], [4, 3, 0.475]);

  // Setas: um passo da grade (0,25 m); Shift: 1 m.
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Shift+ArrowDown');
  await expect(page.locator('.queue-message')).toHaveText('Poste movido.');

  // Delete apaga; Ctrl+Z traz de volta.
  await page.keyboard.press('Delete');
  await expect(page.locator('.queue-message')).toContainText('Poste removido');
  await page.keyboard.press('Control+z');
  await expect(page.locator('.queue-message')).toHaveText('Última alteração desfeita.');

  const scene = await save(page, 'E2E arraste');
  expect(scene.posts).toHaveLength(1);
  expect(scene.posts[0].position.x).toBeCloseTo(4.25, 6);
  expect(scene.posts[0].position.z).toBeCloseTo(4, 6);
  expect(errors).toEqual([]);
});

test('Esc cancela o arraste em andamento', async ({ page }) => {
  await page.getByRole('button', { name: 'Selecionar ou arrastar poste para a planta' }).click();
  await click(page, 2, 2);
  const history = await page.locator('.undo-redo-count').textContent();
  const a = await floorPoint(page, 2, 2, 0.475); const b = await floorPoint(page, 5, 5, 0.475);
  await page.mouse.move(a.x, a.y); await page.mouse.down(); await page.mouse.move(b.x, b.y, { steps: 8 });
  await page.keyboard.press('Escape');
  await page.mouse.up(); await settled(page);
  expect(await page.locator('.undo-redo-count').textContent()).toBe(history);
});

test('área restrita: arrastar canto, criar canto, renomear e mover com o mouse', async ({ page }, info) => {
  const errors: string[] = []; page.on('pageerror', (error) => errors.push(error.message));
  await page.getByRole('button', { name: 'Área restrita', exact: true }).click();
  await drag(page, [1, 1], [3, 3]);
  await page.getByRole('button', { name: 'Usar área', exact: true }).click();
  await page.getByRole('button', { name: 'Selecionar ou arrastar poste para a planta' }).click();

  // Selecionar a área e arrastar o canto (3, 3) para (4, 3.5).
  await click(page, 2, 2);
  await expect(page.getByLabel('Área restrita selecionada')).toBeVisible();
  await drag(page, [3, 3, 0.06], [4, 3.5, 0.06]);
  await expect(page.locator('.queue-message')).toHaveText('Canto da área ajustado.');

  // Círculo do meio do lado de baixo (de (1,1) a (3,1)) vira um canto novo em (2, 0.5).
  await drag(page, [2, 1, 0.06], [2, 0.5, 0.06]);
  await expect(page.locator('.queue-message')).toHaveText('Canto acrescentado à área.');

  // Renomear.
  const name = page.getByLabel('Área restrita selecionada').getByLabel('Nome', { exact: true });
  await name.fill('Balcão'); await name.press('Enter');
  await expect(page.locator('.queue-message')).toHaveText('Nome da área atualizado.');

  // Arrastar o corpo da área move tudo 1 m para a direita.
  await drag(page, [2, 2], [3, 2]);
  await expect(page.locator('.queue-message')).toHaveText('Área movida.');

  await page.locator('.editor-shortcuts summary').click();
  await page.screenshot({ path: info.outputPath('area-edit.png') });
  const scene = await save(page, 'E2E área');
  const area = scene.restrictedAreas[0];
  expect(area.name).toBe('Balcão');
  expect(area.vertices.map((v: { x: number; z: number }) => [v.x, v.z])).toEqual([[2, 1], [3, 0.5], [4, 1], [5, 3.5], [2, 3]]);
  expect(errors).toEqual([]);
});
