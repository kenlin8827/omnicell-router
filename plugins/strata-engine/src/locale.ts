/**
 * The plugin's OWN copy (ADR-0049): every operator-facing string this package
 * renders, as locale maps. Nothing here references the console's dictionary —
 * a locale the map lacks falls back to en-US, and a new language the console
 * gains needs no plugin release to keep rendering.
 */
export const assetFrontEnd = {
  'en-US': 'Strata front-end runtime (Python)',
  'zh-CN': '前端运行时（含 Python）',
  'de-DE': 'Strata-Frontend-Laufzeit (Python)',
  'es-ES': 'Entorno frontal de Strata (Python)',
  'fr-FR': 'Frontal d’exécution Strata (Python)',
  'ja-JP': 'Strata フロントエンドランタイム（Python）',
  'ko-KR': 'Strata 프런트엔드 런타임(Python)',
  'pt-BR': 'Front-end do Strata (Python)',
};

export const assetShape = {
  'en-US': 'Shape engine',
  'zh-CN': '形状引擎',
  'de-DE': 'Shape-Engine',
  'es-ES': 'Motor shape',
  'fr-FR': 'Moteur shape',
  'ja-JP': 'シェイプエンジン',
  'ko-KR': '셰이프 엔진',
  'pt-BR': 'Motor shape',
};

export const runSpec = {
  'en-US': 'Speculative draft',
  'zh-CN': '预测草稿器',
  'de-DE': 'Spekulativer Entwurf',
  'es-ES': 'Borrador especulativo',
  'fr-FR': 'Brouillon spéculatif',
  'ja-JP': '推測ドラフト',
  'ko-KR': '추측 드래프트',
  'pt-BR': 'Rascunho especulativo',
};

export const runSpecAuto = {
  'en-US': 'Auto (recommended)',
  'zh-CN': '自动（推荐）',
  'de-DE': 'Auto (empfohlen)',
  'es-ES': 'Auto (recomendado)',
  'fr-FR': 'Auto (recommandé)',
  'ja-JP': '自動（推奨）',
  'ko-KR': '자동(권장)',
  'pt-BR': 'Automático (recomendado)',
};

export const runSpecHint = {
  'en-US': 'Keep Auto unless you need a specific drafter. Off uses none.',
  'zh-CN': '一般保持自动。没有特殊需要就别改。关闭则不用草稿器。',
  'de-DE': 'Auto belassen, außer ein bestimmter Drafter ist nötig. Aus nutzt keinen.',
  'es-ES': 'Deja Auto salvo que necesites un borrador concreto. Desactivado no usa ninguno.',
  'fr-FR': 'Gardez Auto sauf besoin d’un brouillon précis. Désactivé n’en utilise aucun.',
  'ja-JP': '特別な指定がなければ自動のまま。オフはドラフトを使いません。',
  'ko-KR': '특별한 필요가 없으면 자동을 유지하세요. 끄기는 드래프트를 쓰지 않습니다.',
  'pt-BR': 'Mantenha Automático salvo se precisar de um rascunho específico. Desligado não usa nenhum.',
};

export const runSpecOff = {
  'en-US': 'Off',
  'zh-CN': '关闭',
  'de-DE': 'Aus',
  'es-ES': 'Desactivado',
  'fr-FR': 'Désactivé',
  'ja-JP': 'オフ',
  'ko-KR': '끄기',
  'pt-BR': 'Desligado',
};

export const strataProfileIntro = {
  'en-US': 'Strata runs from its own workspace: the gateway finds the tree (serve/, .venv/), matches this model\'s pack, and writes the run config — pack, shard, PLE table, expert profile, MTP head, context, KV — on every launch. Nothing here is required; these rows only override what the gateway could not infer.',
  'zh-CN': 'Strata 从它自己的工作区运行：网关自己找到那棵树（serve/、.venv/）、按模型匹到对应的 pack，并在每次启动时生成运行配置——pack、分片、PLE 表、专家画像、MTP 头、上下文、KV。这里没有必填项；下面只是网关推断不出来时的覆盖。',
  'de-DE': 'Strata läuft aus seinem eigenen Arbeitsbereich: Das Gateway findet den Baum (serve/, .venv/), ordnet das Pack des Modells zu und schreibt bei jedem Start die Laufzeitkonfiguration — Pack, Shard, PLE-Tabelle, Expertenprofil, MTP-Kopf, Kontext, KV. Hier ist nichts Pflicht; diese Zeilen überschreiben nur, was das Gateway nicht ableiten konnte.',
  'es-ES': 'Strata se ejecuta desde su propio espacio de trabajo: la puerta de enlace encuentra el árbol (serve/, .venv/), empareja el pack de este modelo y escribe la configuración de ejecución —pack, fragmento, tabla PLE, perfil de expertos, cabeza MTP, contexto, KV— en cada arranque. Aquí nada es obligatorio; estas filas solo sobrescriben lo que la puerta de enlace no pudo deducir.',
  'fr-FR': 'Strata s\'exécute depuis son propre espace de travail : la passerelle trouve l\'arborescence (serve/, .venv/), associe le pack de ce modèle et écrit la configuration d\'exécution — pack, shard, table PLE, profil d\'experts, tête MTP, contexte, KV — à chaque lancement. Rien ici n\'est obligatoire ; ces lignes ne remplacent que ce que la passerelle n\'a pas pu déduire.',
  'ja-JP': 'Strata は自身のワークスペースから動作します。ゲートウェイがツリー（serve/、.venv/）を見つけ、このモデルの pack を対応づけ、起動のたびに実行構成——pack、シャード、PLE テーブル、エキスパートプロファイル、MTP ヘッド、コンテキスト、KV——を書き出します。ここに必須項目はありません。以下の行はゲートウェイが推測できなかった場合の上書きだけです。',
  'ko-KR': 'Strata는 자체 워크스페이스에서 실행됩니다. 게이트웨이가 트리(serve/, .venv/)를 찾고 이 모델의 pack을 연결하며, 실행할 때마다 실행 구성을 기록합니다 — pack, 샤드, PLE 테이블, 전문가 프로필, MTP 헤드, 컨텍스트, KV. 여기서 필수 항목은 없습니다. 아래 항목은 게이트웨이가 추론하지 못했을 때의 재정의일 뿐입니다.',
  'pt-BR': 'O Strata roda a partir do próprio workspace: o gateway encontra a árvore (serve/, .venv/), associa o pack deste modelo e grava a configuração de execução — pack, shard, tabela PLE, perfil de especialistas, cabeça MTP, contexto, KV — a cada inicialização. Nada aqui é obrigatório; estas linhas só substituem o que o gateway não conseguiu deduzir.',
};

export const strataWorkspace = {
  'en-US': 'Strata directory',
  'zh-CN': 'Strata 目录',
  'de-DE': 'Strata-Verzeichnis',
  'es-ES': 'Directorio de Strata',
  'fr-FR': 'Répertoire Strata',
  'ja-JP': 'Strata ディレクトリ',
  'ko-KR': 'Strata 디렉터리',
  'pt-BR': 'Diretório do Strata',
};

export const strataWorkspaceHint = {
  'en-US': 'The front-end (serve/server.py). Defaults to strata/runtime under the gateway home, installed with the engine. Change it only to use a different copy.',
  'zh-CN': '前端（serve/server.py）。默认是网关主目录下的 strata/runtime，随引擎一起安装。只有要换一份时才改。',
  'de-DE': 'Das Frontend (serve/server.py). Standard ist strata/runtime im Gateway-Home, zusammen mit der Engine installiert. Nur ändern, um eine andere Kopie zu nutzen.',
  'es-ES': 'El frontal (serve/server.py). Por defecto, strata/runtime en la carpeta de la puerta de enlace, instalado con el motor. Cámbialo solo para usar otra copia.',
  'fr-FR': 'Le frontal (serve/server.py). Par défaut : strata/runtime dans le dossier de la passerelle, installé avec le moteur. À modifier seulement pour une autre copie.',
  'ja-JP': 'フロントエンド（serve/server.py）。既定はゲートウェイホームの strata/runtime で、エンジンと一緒にインストールされます。別のコピーを使うときだけ変更します。',
  'ko-KR': '프런트엔드(serve/server.py)입니다. 기본값은 게이트웨이 홈의 strata/runtime이며 엔진과 함께 설치됩니다. 다른 사본을 쓸 때만 바꾸세요.',
  'pt-BR': 'O front-end (serve/server.py). Padrão: strata/runtime na pasta do gateway, instalado com o motor. Altere só para usar outra cópia.',
};

export const strataMmproj = {
  'en-US': 'Vision projector',
  'zh-CN': '视觉投影器',
  'de-DE': 'Vision-Projektor',
  'es-ES': 'Proyector de visión',
  'fr-FR': 'Projecteur de vision',
  'ja-JP': '視覚プロジェクター',
  'ko-KR': '비전 프로젝터',
  'pt-BR': 'Projetor de visão',
};

export const strataMmprojHint = {
  'en-US': 'Saved on this model for this engine, not on the engine install. Empty uses an mmproj beside the model file or under the data models directory; several files, the closest name.',
  'zh-CN': '记在这个模型的这份引擎配置上，不记在引擎安装上。留空则用模型旁边或数据目录 models 里的 mmproj；有多份时用文件名最接近的那份。',
  'de-DE': 'Liegt an diesem Modell für diese Engine, nicht an der Engine-Installation. Leer sucht ein mmproj neben der Modelldatei oder unter dem Daten-models-Ordner; bei mehreren den ähnlichsten Namen.',
  'es-ES': 'Se guarda en este modelo para este motor, no en la instalación del motor. Vacío usa un mmproj junto al archivo o en models de los datos; si hay varios, el nombre más cercano.',
  'fr-FR': 'Enregistré sur ce modèle pour ce moteur, pas sur l\'installation du moteur. Vide : un mmproj à côté du fichier ou dans le dossier models des données ; s\'il y en a plusieurs, le nom le plus proche.',
  'ja-JP': 'このモデルの、このエンジン用の設定に保存する。エンジンのインストール先ではない。空欄ならモデルの隣かデータの models から mmproj を探し、複数あれば名前が最も近いものを使う。',
  'ko-KR': '이 모델의 이 엔진 설정에 저장한다. 엔진 설치본이 아니다. 비우면 모델 옆이나 데이터 models 에서 mmproj 를 찾고, 여러 개면 이름이 가장 가까운 것을 쓴다.',
  'pt-BR': 'Salvo neste modelo para este motor, não na instalação do motor. Vazio usa um mmproj ao lado do arquivo ou em models dos dados; se houver vários, o nome mais próximo.',
};

export const strataKv = {
  'en-US': 'KV storage',
  'zh-CN': 'KV 存储',
  'de-DE': 'KV-Speicher',
  'es-ES': 'Almacenamiento KV',
  'fr-FR': 'Stockage KV',
  'ja-JP': 'KV ストレージ',
  'ko-KR': 'KV 저장소',
  'pt-BR': 'Armazenamento KV',
};

export const strataKvHint = {
  'en-US': 'Written into the generated run config. int8 halves the KV memory; fp16 is the engine default.',
  'zh-CN': '写进生成的运行配置。int8 把 KV 显存减半；fp16 是引擎默认值。',
  'de-DE': 'Wird in die erzeugte Laufzeitkonfiguration geschrieben. int8 halbiert den KV-Speicher; fp16 ist der Standard der Engine.',
  'es-ES': 'Se escribe en la configuración generada. int8 reduce a la mitad la memoria KV; fp16 es el valor por defecto del motor.',
  'fr-FR': 'Écrit dans la configuration générée. int8 divise par deux la mémoire KV ; fp16 est la valeur par défaut du moteur.',
  'ja-JP': '生成される実行構成に書き込まれます。int8 は KV メモリを半分に、fp16 はエンジンの既定値です。',
  'ko-KR': '생성되는 실행 구성에 기록됩니다. int8은 KV 메모리를 절반으로, fp16은 엔진 기본값입니다.',
  'pt-BR': 'Gravado na configuração gerada. int8 reduz pela metade a memória KV; fp16 é o padrão do motor.',
};

export const strataParallel = {
  'en-US': 'Parallel requests',
  'zh-CN': '并行请求',
  'de-DE': 'Parallele Anfragen',
  'es-ES': 'Peticiones paralelas',
  'fr-FR': 'Requêtes parallèles',
  'ja-JP': '並列リクエスト',
  'ko-KR': '병렬 요청',
  'pt-BR': 'Requisições paralelas',
};

export const strataParallelHint = {
  'en-US': 'Requests decoded together (2-8); the engine clamps to what VRAM fits. Empty = one at a time. Each slot costs ~0.56 GiB VRAM and slows single requests on smaller cards, so empty is right for most.',
  'zh-CN': '同时解码的请求数（2-8），引擎按显存自动裁剪。留空 = 1 个接一个。每个槽位约占 0.56 GiB 显存，小显存单卡会降低单请求速度，建议留空。',
  'de-DE': 'Gleichzeitig dekodierte Anfragen (2-8); die Engine begrenzt auf das, was der VRAM hergibt. Leer = eine nach der anderen. Jeder Slot kostet ~0,56 GiB VRAM und bremst Einzelanfragen auf kleineren Karten — leer ist meist richtig.',
  'es-ES': 'Peticiones decodificadas a la vez (2-8); el motor lo recorta según la VRAM. Vacío = una tras otra. Cada ranura cuesta ~0,56 GiB de VRAM y ralentiza la petición única en tarjetas pequeñas, así que vacío suele ser lo correcto.',
  'fr-FR': 'Requêtes décodées ensemble (2-8) ; le moteur plafonne selon la VRAM. Vide = une à la fois. Chaque slot coûte ~0,56 Gio de VRAM et ralentit la requête seule sur les petites cartes — vide convient dans la plupart des cas.',
  'ja-JP': '同時にデコードするリクエスト数（2-8）。エンジンがVRAMに合わせて自動調整します。空欄 = 1件ずつ。各スロットは約0.56 GiBのVRAMを使い、小さめの単一GPUでは単一リクエストが遅くなるため、通常は空欄のままにします。',
  'ko-KR': '동시에 디코딩하는 요청 수(2-8). 엔진이 VRAM에 맞게 자동으로 줄입니다. 비우면 = 한 번에 하나. 슬롯당 약 0.56GiB VRAM을 쓰며 작은 단일 카드에서는 단일 요청이 느려지므로 보통 비워 두세요.',
  'pt-BR': 'Requisições decodificadas juntas (2-8); o motor limita ao que a VRAM comporta. Vazio = uma por vez. Cada slot custa ~0,56 GiB de VRAM e torna a requisição única mais lenta em placas menores — vazio costuma ser o certo.',
};

export const strataPython = {
  'en-US': 'Python interpreter',
  'zh-CN': 'Python 解释器',
  'de-DE': 'Python-Interpreter',
  'es-ES': 'Intérprete de Python',
  'fr-FR': 'Interpréteur Python',
  'ja-JP': 'Python インタプリタ',
  'ko-KR': 'Python 인터프리터',
  'pt-BR': 'Interpretador Python',
};

export const strataPythonHint = {
  'en-US': 'Optional. Defaults to python/python.exe in that directory, or its .venv.',
  'zh-CN': '可选。默认用该目录下的 python/python.exe，没有则用 .venv。',
  'de-DE': 'Optional. Standard ist python/python.exe in diesem Verzeichnis, sonst das .venv.',
  'es-ES': 'Opcional. Por defecto, python/python.exe en ese directorio, o su .venv.',
  'fr-FR': 'Facultatif. Par défaut, python/python.exe dans ce dossier, sinon son .venv.',
  'ja-JP': '任意。既定はそのディレクトリの python/python.exe、なければ .venv です。',
  'ko-KR': '선택. 기본값은 그 디렉터리의 python/python.exe이고, 없으면 .venv입니다.',
  'pt-BR': 'Opcional. Por padrão, python/python.exe nesse diretório, ou o .venv.',
};

export const strataSetupIntro = {
  'en-US': 'Where this engine keeps its front-end and data. The paths shown are the ones a launch uses. Edit a field only to point somewhere else.',
  'zh-CN': '这个引擎的前端和数据放在这里。框里显示的就是启动时用的路径，只有要改到别处时才动。',
  'de-DE': 'Hier liegen Frontend und Daten dieser Engine. Die angezeigten Pfade sind die, die ein Start verwendet. Ein Feld nur ändern, um woandershin zu zeigen.',
  'es-ES': 'Dónde guarda este motor su frontal y sus datos. Las rutas que se muestran son las que usa un arranque. Edita un campo solo para apuntar a otro sitio.',
  'fr-FR': 'Où ce moteur range son frontal et ses données. Les chemins affichés sont ceux qu\'un lancement utilise. Ne modifier un champ que pour viser ailleurs.',
  'ja-JP': 'このエンジンのフロントエンドとデータの場所です。表示されているパスが起動時に使われます。別の場所を指すときだけ編集します。',
  'ko-KR': '이 엔진의 프런트엔드와 데이터가 있는 곳입니다. 표시된 경로가 실행에 쓰입니다. 다른 곳을 가리킬 때만 수정하세요.',
  'pt-BR': 'Onde este motor guarda o front-end e os dados. Os caminhos exibidos são os que a execução usa. Edite um campo só para apontar outro lugar.',
};

export const strataDataRoot = {
  'en-US': 'Strata data directory',
  'zh-CN': 'Strata 数据目录',
  'de-DE': 'Strata-Datenverzeichnis',
  'es-ES': 'Directorio de datos de Strata',
  'fr-FR': 'Répertoire de données Strata',
  'ja-JP': 'Strata データディレクトリ',
  'ko-KR': 'Strata 데이터 디렉터리',
  'pt-BR': 'Diretório de dados do Strata',
};

export const strataDataRootHint = {
  'en-US': 'Where packs/, models/ and mtp/ live. Defaults to strata/data under the gateway home.',
  'zh-CN': 'packs/、models/、mtp/ 所在目录。默认是网关主目录下的 strata/data。',
  'de-DE': 'Hier liegen packs/, models/ und mtp/. Standard ist strata/data im Gateway-Home.',
  'es-ES': 'Donde viven packs/, models/ y mtp/. Por defecto, strata/data en la carpeta de la puerta de enlace.',
  'fr-FR': 'Là où se trouvent packs/, models/ et mtp/. Par défaut : strata/data dans le dossier de la passerelle.',
  'ja-JP': 'packs/、models/、mtp/ のあるディレクトリ。既定はゲートウェイホームの strata/data です。',
  'ko-KR': 'packs/, models/, mtp/가 있는 디렉터리입니다. 기본값은 게이트웨이 홈의 strata/data입니다.',
  'pt-BR': 'Onde ficam packs/, models/ e mtp/. Padrão: strata/data na pasta do gateway.',
};

export const strataSectionAdvanced = {
  'en-US': 'Advanced',
  'zh-CN': '高级',
  'de-DE': 'Erweitert',
  'es-ES': 'Avanzado',
  'fr-FR': 'Avancé',
  'ja-JP': '詳細',
  'ko-KR': '고급',
  'pt-BR': 'Avançado',
};
