const { SlashCommandBuilder, ContextMenuCommandBuilder, ApplicationCommandType } = require('discord.js');

const commands = [
  new SlashCommandBuilder()
    .setName('voice')
    .setDescription('Зайти в твой голосовой канал и отвечать на вопросы голосом'),

  new SlashCommandBuilder()
    .setName('leave')
    .setDescription('Выйти из голосового канала'),

  new SlashCommandBuilder()
    .setName('ask')
    .setDescription('Задать вопрос боту и получить ответ в чате')
    .addStringOption((option) =>
      option
        .setName('question')
        .setDescription('Твой вопрос')
        .setRequired(true)
        .setMaxLength(1500)
    ),

  new SlashCommandBuilder()
    .setName('tts')
    .setDescription('Озвучить твой текст голосом Меллстроя в голосовом канале')
    .addStringOption((option) =>
      option
        .setName('text')
        .setDescription('Текст для озвучки')
        .setRequired(true)
        .setMaxLength(500)
    )
    .addStringOption((option) =>
      option
        .setName('mood')
        .setDescription('Настроение голоса (по умолчанию обычный)')
        .setRequired(false)
        .addChoices(
          { name: 'Обычный', value: 'neutral' },
          { name: 'Злой', value: 'angry' },
          { name: 'Добрый', value: 'kind' }
        )
    ),

  new SlashCommandBuilder()
    .setName('say')
    .setDescription('Написать вопрос нейросети — ответ прозвучит голосом Меллстроя только в войсе')
    .addStringOption((option) =>
      option
        .setName('question')
        .setDescription('Твой вопрос или тема')
        .setRequired(true)
        .setMaxLength(1500)
    ),

  new SlashCommandBuilder()
    .setName('stop')
    .setDescription('Экстренно прервать текущее озвучивание в голосовом канале'),

  new SlashCommandBuilder()
    .setName('video')
    .setDescription('Сгенерировать видео с бегающей ватермаркой «Блогер Меллстрой»')
    .addStringOption((option) =>
      option
        .setName('model')
        .setDescription('Модель генерации видео')
        .setRequired(true)
        .setAutocomplete(true)
    )
    .addStringOption((option) =>
      option
        .setName('prompt')
        .setDescription('Описание видео (промпт)')
        .setRequired(true)
        .setMaxLength(1500)
    )
    .addAttachmentOption((option) =>
      option
        .setName('image')
        .setDescription('Референсное изображение (1 шт., требуется для большинства моделей)')
        .setRequired(false)
    )
    .addIntegerOption((option) =>
      option
        .setName('duration')
        .setDescription('Длительность видео в секундах (по умолчанию 5)')
        .setRequired(false)
        .addChoices(
          { name: '5 сек', value: 5 },
          { name: '10 сек', value: 10 },
          { name: '15 сек', value: 15 }
        )
    )
    .addStringOption((option) =>
      option
        .setName('quality')
        .setDescription('Качество видео (по умолчанию 720P)')
        .setRequired(false)
        .addChoices(
          { name: '720P', value: '720P' },
          { name: '1080P', value: '1080P' }
        )
    )
    .addStringOption((option) =>
      option
        .setName('aspect_ratio')
        .setDescription('Соотношение сторон (по умолчанию 16:9)')
        .setRequired(false)
        .addChoices(
          { name: '16:9', value: '16:9' },
          { name: '9:16', value: '9:16' },
          { name: '1:1', value: '1:1' }
        )
    ),

  new SlashCommandBuilder()
    .setName('image')
    .setDescription('Сгенерировать изображение через выбранную модель')
    .addStringOption((option) =>
      option
        .setName('model')
        .setDescription('Модель генерации изображений')
        .setRequired(true)
        .addChoices(
          { name: 'Qwen 0925', value: 'qwenimg' },
          { name: 'GEM 2.5', value: 'gem25' },
          { name: 'GEM 3.0', value: 'gem30' },
          { name: 'GEM 3.1', value: 'gem31' },
          { name: 'Hunyuan 3.0', value: 'hunyuan3' },
          { name: 'Jimeng 4.0', value: 'dream4' },
          { name: 'Midjourney v7', value: 'mj7' },
          { name: 'Seedream 5.0-lite', value: 'seedream5lite' },
          { name: 'Seedream 4.5', value: 'seedream45' }
        )
    )
    .addStringOption((option) =>
      option
        .setName('prompt')
        .setDescription('Описание изображения (промпт)')
        .setRequired(true)
        .setMaxLength(1500)
    )
    .addStringOption((option) =>
      option
        .setName('quality')
        .setDescription('Качество (по умолчанию 2K)')
        .setRequired(false)
        .addChoices(
          { name: '1K', value: '1K' },
          { name: '2K', value: '2K' }
        )
    )
    .addStringOption((option) =>
      option
        .setName('aspect_ratio')
        .setDescription('Соотношение сторон (по умолчанию 1:1)')
        .setRequired(false)
        .addChoices(
          { name: '1:1', value: '1:1' },
          { name: '16:9', value: '16:9' },
          { name: '9:16', value: '9:16' }
        )
    )
    .addAttachmentOption((option) =>
      option
        .setName('image')
        .setDescription('Референсное изображение (необязательно)')
        .setRequired(false)
    ),

  new SlashCommandBuilder()
    .setName('itsme')
    .setDescription('Установить свой голос из Fish Audio для сообщений в TTS-канале')
    .addStringOption((option) =>
      option
        .setName('voice_id')
        .setDescription('reference_id голоса из Fish Audio (или "default" для Меллстроя)')
        .setRequired(true)
        .setMaxLength(120)
    ),

  new SlashCommandBuilder()
    .setName('help')
    .setDescription('Показать список всех команд и возможностей бота'),

  new SlashCommandBuilder()
    .setName('roast')
    .setDescription('Жёсткая прожарка участника голосом Меллстроя')
    .addUserOption((option) =>
      option
        .setName('user')
        .setDescription('Кого прожарить')
        .setRequired(true)
    )
    .addStringOption((option) =>
      option
        .setName('topic')
        .setDescription('За что или повод (необязательно)')
        .setRequired(false)
        .setMaxLength(300)
    ),

  new SlashCommandBuilder()
    .setName('roast_img')
    .setDescription('Жёстко прожарить картинку или мем голосом Меллстроя')
    .addAttachmentOption((option) =>
      option
        .setName('image')
        .setDescription('Картинка для прожарки')
        .setRequired(true)
    )
    .addStringOption((option) =>
      option
        .setName('comment')
        .setDescription('Дополнительный комментарий (необязательно)')
        .setRequired(false)
        .setMaxLength(300)
    ),

  new SlashCommandBuilder()
    .setName('voices')
    .setDescription('Поиск голосов в каталоге Fish Audio прямо из Discord')
    .addStringOption((option) =>
      option
        .setName('query')
        .setDescription('Название голоса или имя (например: меллстрой, путин, anime)')
        .setRequired(true)
        .setMaxLength(100)
    ),

  new SlashCommandBuilder()
    .setName('preset_save')
    .setDescription('Сохранить пресет (голос, фразу для TTS-канала или фразу для /tts)')
    .addStringOption((option) =>
      option
        .setName('type')
        .setDescription('Тип пресета')
        .setRequired(true)
        .addChoices(
          { name: 'Голос (Fish Audio ID)', value: 'voice' },
          { name: 'Фраза (для канала TTS)', value: 'phrase' },
          { name: 'TTS (фраза для /tts)', value: 'tts' }
        )
    )
    .addStringOption((option) =>
      option
        .setName('name')
        .setDescription('Короткое название пресета')
        .setRequired(true)
        .setMaxLength(60)
    )
    .addStringOption((option) =>
      option
        .setName('value')
        .setDescription('Текст фразы ИЛИ ID голоса из Fish Audio')
        .setRequired(true)
        .setMaxLength(500)
    )
    .addStringOption((option) =>
      option
        .setName('mood')
        .setDescription('Настроение (только для типа TTS)')
        .setRequired(false)
        .addChoices(
          { name: 'Обычный', value: 'neutral' },
          { name: 'Злой', value: 'angry' },
          { name: 'Добрый', value: 'kind' }
        )
    ),

  new SlashCommandBuilder()
    .setName('preset')
    .setDescription('Выбрать и запустить сохранённый пресет (с фильтром)')
    .addStringOption((option) =>
      option
        .setName('filter')
        .setDescription('Фильтр по типу пресетов')
        .setRequired(false)
        .addChoices(
          { name: 'Все', value: 'all' },
          { name: 'Голоса', value: 'voice' },
          { name: 'Фразы (канал TTS)', value: 'phrase' },
          { name: 'TTS (/tts)', value: 'tts' }
        )
    )
    .addStringOption((option) =>
      option
        .setName('name')
        .setDescription('Название пресета (если не указать — откроется меню с фильтром)')
        .setRequired(false)
        .setAutocomplete(true)
    ),

  new SlashCommandBuilder()
    .setName('preset_delete')
    .setDescription('Удалить сохранённый пресет')
    .addStringOption((option) =>
      option
        .setName('name')
        .setDescription('Название пресета для удаления')
        .setRequired(true)
        .setAutocomplete(true)
    ),

  new SlashCommandBuilder()
    .setName('battle_ai')
    .setDescription('Битва нейросетей в войсе: Toly Summer спорит с Меллстроем')
    .addStringOption((option) =>
      option
        .setName('topic')
        .setDescription('Тема спора')
        .setRequired(true)
        .setMaxLength(300)
    )
    .addIntegerOption((option) =>
      option
        .setName('rounds')
        .setDescription('Количество раундов (по умолчанию 3)')
        .setRequired(false)
        .setMinValue(2)
        .setMaxValue(5)
    ),

  new SlashCommandBuilder()
    .setName('diss')
    .setDescription('Злой рэп / дисс на участника голосом Меллстроя')
    .addUserOption((option) =>
      option
        .setName('user')
        .setDescription('На кого написать дисс')
        .setRequired(true)
    )
    .addStringOption((option) =>
      option
        .setName('reason')
        .setDescription('За что или детали (необязательно)')
        .setRequired(false)
        .setMaxLength(300)
    ),

  new SlashCommandBuilder()
    .setName('judge')
    .setDescription('Суд Меллстроя: двое спорят, бот выносит приговор в войсе')
    .addUserOption((option) =>
      option
        .setName('user1')
        .setDescription('Первый спорщик')
        .setRequired(true)
    )
    .addUserOption((option) =>
      option
        .setName('user2')
        .setDescription('Второй спорщик')
        .setRequired(true)
    )
    .addStringOption((option) =>
      option
        .setName('dispute')
        .setDescription('Суть спора')
        .setRequired(true)
        .setMaxLength(500)
    ),

  new SlashCommandBuilder()
    .setName('ping')
    .setDescription('Проверить задержку и доступность всех API (Discord, Whisper, LLM, Fish Audio, Video)'),

  new SlashCommandBuilder()
    .setName('sound')
    .setDescription('Воспроизвести локальный мем/звук из папки assets/sounds')
    .addStringOption((option) =>
      option
        .setName('name')
        .setDescription('Название файла звука')
        .setRequired(true)
        .setAutocomplete(true)
    ),

  new SlashCommandBuilder()
    .setName('mode')
    .setDescription('Выбрать режим характера бота (23 режима)')
    .addStringOption((option) =>
      option
        .setName('name')
        .setDescription('Режим (нормальный, злой, выслушивает и др.)')
        .setRequired(true)
        .setAutocomplete(true)
    ),

  new SlashCommandBuilder()
    .setName('instruct')
    .setDescription('Дать боту дополнительную задачу поверх основной инструкции из .env')
    .addStringOption((option) =>
      option
        .setName('text')
        .setDescription('Инструкция (например: "будь злым, но выслушай и ответь" или "сброс")')
        .setRequired(true)
        .setMaxLength(500)
    ),

  new SlashCommandBuilder()
    .setName('panel')
    .setDescription('Отправить пользовательскую панель управления (без админ-кнопок)'),

  new SlashCommandBuilder()
    .setName('profile')
    .setDescription('Показать профиль и статистику пользователя')
    .addUserOption((option) =>
      option
        .setName('user')
        .setDescription('Чей профиль показать (по умолчанию твой)')
        .setRequired(false)
    ),

  new SlashCommandBuilder()
    .setName('mp3')
    .setDescription('Воспроизвести прикреплённый MP3-файл в голосовом канале')
    .addAttachmentOption((option) =>
      option
        .setName('file')
        .setDescription('MP3-файл для воспроизведения')
        .setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName('radio')
    .setDescription('Включить радио burmalda.fm (мешапы без скачивания + плеер)')
    .addStringOption((option) =>
      option
        .setName('track')
        .setDescription('Выбрать трек (необязательно — иначе включится случайный)')
        .setRequired(false)
        .setAutocomplete(true)
    ),

  new ContextMenuCommandBuilder()
    .setName('Сохранить в пресет')
    .setType(ApplicationCommandType.Message),
];

module.exports = {
  commands,
  commandsJSON: commands.map((cmd) => cmd.toJSON()),
};
