/** Localized skill references and tool rows. */

/** Dictionary namespace owned by this plugin. */
export const NS = 'skill'

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  'row.title': '加载技能',
  'row.running': '正在加载 skill',
  'row.preparing': '准备加载技能',
  'row.failed': 'skill 加载失败',
  'row.stopped': 'skill 加载已中止',
  'row.instructions': '说明',
  'row.inspect': '查看',
  'menu.userOnly': '仅用户',
  'mention.insert': '添加到输入框',
  'mention.preview': '查看技能文件',
  'mention.disabled': '当前无法编辑草稿',
  'mention.failed': '无法使用此技能。请重新打开技能菜单再试。',
} satisfies Record<string, string>

/** The skill namespace key union. */
export type SkillKey = keyof typeof zh

/** English dictionary, checked complete against the zh key set. */
export const en = {
  'row.title': 'Skill',
  'row.running': 'Loading skill',
  'row.preparing': 'Preparing to load a skill',
  'row.failed': 'Skill load failed',
  'row.stopped': 'Skill load stopped',
  'row.instructions': 'Instructions',
  'row.inspect': 'Inspect',
  'menu.userOnly': 'user-only',
  'mention.insert': 'Add to message',
  'mention.preview': 'View skill file',
  'mention.disabled': 'This draft can’t be edited right now',
  'mention.failed': 'This skill is unavailable. Reopen the skill menu and try again.',
} satisfies Record<SkillKey, string>

/** Japanese copy, checked against the English keys. */
export const ja = {
  'row.title': 'スキル',
  'row.running': 'スキルを読み込み中',
  'row.preparing': 'スキルの読み込みを準備中',
  'row.failed': 'スキルの読み込みに失敗しました',
  'row.stopped': 'スキルの読み込みが停止しました',
  'row.instructions': '手順',
  'row.inspect': '検査',
  'menu.userOnly': 'ユーザー専用',
  'mention.insert': '入力欄に追加',
  'mention.preview': 'スキルファイルを表示',
  'mention.disabled': '今は下書きを編集できません',
  'mention.failed': 'このスキルは利用できません。スキルメニューを開き直してください。',
} satisfies Record<keyof typeof en, string>

/** Spanish dictionary, checked against the English keys. */
export const es = {
  'row.title': 'Habilidad',
  'row.running': 'Habilidad de carga',
  'row.preparing': 'Preparándose para cargar una habilidad',
  'row.failed': 'La carga de habilidades falló',
  'row.stopped': 'Carga de habilidades detenida',
  'row.instructions': 'Instrucciones',
  'row.inspect': 'Inspeccionar',
  'menu.userOnly': 'solo usuario',
  'mention.insert': 'Añadir al mensaje',
  'mention.preview': 'Ver archivo de la habilidad',
  'mention.disabled': 'Ahora no se puede editar el borrador',
  'mention.failed': 'Esta habilidad no está disponible. Vuelve a abrir el menú de habilidades e inténtalo de nuevo.',
} satisfies Record<keyof typeof en, string>

/** French dictionary, checked against the English keys. */
export const fr = {
  'row.title': 'Compétence',
  'row.running': 'Compétence de chargement',
  'row.preparing': 'Préparation du chargement d’une compétence',
  'row.failed': 'Échec du chargement des compétences',
  'row.stopped': 'Chargement de compétences arrêté',
  'row.instructions': 'Instructions',
  'row.inspect': 'Inspecter',
  'menu.userOnly': 'utilisateur uniquement',
  'mention.insert': 'Ajouter au message',
  'mention.preview': 'Voir le fichier de la compétence',
  'mention.disabled': 'Ce brouillon ne peut pas être modifié pour le moment',
  'mention.failed': 'Cette compétence est indisponible. Rouvrez le menu des compétences et réessayez.',
} satisfies Record<keyof typeof en, string>

/** German dictionary, checked against the English keys. */
export const de = {
  'row.title': 'Geschicklichkeit',
  'row.running': 'Ladefähigkeit',
  'row.preparing': 'Das Laden eines Skills wird vorbereitet',
  'row.failed': 'Das Laden des Skills ist fehlgeschlagen',
  'row.stopped': 'Das Laden der Fertigkeiten wurde gestoppt',
  'row.instructions': 'Anweisungen',
  'row.inspect': 'Inspizieren',
  'menu.userOnly': 'Nur für Benutzer',
  'mention.insert': 'Zur Nachricht hinzufügen',
  'mention.preview': 'Skill-Datei anzeigen',
  'mention.disabled': 'Der Entwurf lässt sich gerade nicht bearbeiten',
  'mention.failed': 'Dieser Skill ist nicht verfügbar. Öffne das Skill-Menü erneut und versuche es noch einmal.',
} satisfies Record<keyof typeof en, string>

/** Russian dictionary, checked against the English keys. */
export const ru = {
  'row.title': 'Навык',
  'row.running': 'Загрузка навыка',
  'row.preparing': 'Подготовка к загрузке навыка',
  'row.failed': 'Не удалось загрузить навык',
  'row.stopped': 'Загрузка навыка остановлена',
  'row.instructions': 'Инструкции',
  'row.inspect': 'Просмотреть',
  'menu.userOnly': 'только для пользователей',
  'mention.insert': 'Добавить в сообщение',
  'mention.preview': 'Открыть файл навыка',
  'mention.disabled': 'Сейчас черновик нельзя изменить',
  'mention.failed': 'Навык недоступен. Откройте меню навыков и повторите попытку.',
} satisfies Record<keyof typeof en, string>

/** Portuguese dictionary, checked against the English keys. */
export const pt = {
  'row.title': 'Habilidade',
  'row.running': 'Habilidade de carregamento',
  'row.preparing': 'Preparando-se para carregar uma habilidade',
  'row.failed': 'Falha no carregamento da habilidade',
  'row.stopped': 'Carga de habilidade interrompida',
  'row.instructions': 'Instruções',
  'row.inspect': 'Inspecionar',
  'menu.userOnly': 'somente usuário',
  'mention.insert': 'Adicionar à mensagem',
  'mention.preview': 'Ver arquivo da habilidade',
  'mention.disabled': 'Não é possível editar o rascunho agora',
  'mention.failed': 'Esta habilidade não está disponível. Abra o menu de habilidades e tente novamente.',
} satisfies Record<keyof typeof en, string>
