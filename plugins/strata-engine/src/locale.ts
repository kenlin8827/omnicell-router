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
  'de-DE': 'Automatisch (empfohlen)',
  'es-ES': 'Automático (recomendado)',
  'fr-FR': 'Automatique (recommandé)',
  'ja-JP': '自動（推奨）',
  'ko-KR': '자동(권장)',
  'pt-BR': 'Automático (recomendado)',
};

export const runSpecHint = {
  'en-US': 'Keep Auto unless you need a specific drafter. Off uses none.',
  'zh-CN': '一般保持自动。没有特殊需要就别改。关闭则不用草稿器。',
  'de-DE': 'Automatisch belassen, außer ein bestimmter Drafter ist nötig. Aus nutzt keinen.',
  'es-ES': 'Deja el modo automático salvo que necesites un borrador concreto. Desactivado no usa ninguno.',
  'fr-FR': 'Gardez le mode automatique sauf besoin d’un brouillon précis. Désactivé n’en utilise aucun.',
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
  'en-US': 'Strata runs from its own workspace and regenerates the run config on every launch. Every row here is an optional override — leave it empty to use what the gateway inferred.',
  'zh-CN': 'Strata 从它自己的工作区运行，每次启动自动生成运行配置。下面全是可选的覆盖项，留空就按网关的推断运行。',
  'de-DE': 'Strata läuft aus seinem eigenen Arbeitsbereich und erzeugt bei jedem Start die Laufzeitkonfiguration neu. Alles hier ist eine optionale Überschreibung — leer lassen, um die Ableitung des Gateways zu verwenden.',
  'es-ES': 'Strata se ejecuta desde su propio espacio de trabajo y regenera la configuración de ejecución en cada arranque. Todo lo de aquí es una sobrescritura opcional: déjalo vacío para usar lo que dedujo la puerta de enlace.',
  'fr-FR': 'Strata s\'exécute depuis son propre espace de travail et régénère la configuration d\'exécution à chaque lancement. Tout ici est une substitution facultative — laissez vide pour utiliser ce que la passerelle a déduit.',
  'ja-JP': 'Strata は自身のワークスペースから動作し、起動のたびに実行構成を生成し直します。ここにあるのはすべて任意の上書きで、空欄ならゲートウェイの推測どおりに実行されます。',
  'ko-KR': 'Strata는 자체 워크스페이스에서 실행되며 실행할 때마다 실행 구성을 새로 생성합니다. 여기 있는 항목은 모두 선택적 재정의이며, 비워 두면 게이트웨이가 추론한 값으로 실행됩니다.',
  'pt-BR': 'O Strata roda a partir do próprio workspace e regenera a configuração de execução a cada inicialização. Tudo aqui é uma substituição opcional — deixe vazio para usar o que o gateway deduziu.',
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
  'en-US': 'The front-end (serve/server.py). Defaults to engines/strata/runtime under the gateway home, installed with the engine. Change it only to use a different copy.',
  'zh-CN': '前端（serve/server.py）。默认是网关主目录下的 engines/strata/runtime，随引擎一起安装。只有要换一份时才改。',
  'de-DE': 'Das Frontend (serve/server.py). Standard ist engines/strata/runtime im Gateway-Home, zusammen mit der Engine installiert. Nur ändern, um eine andere Kopie zu nutzen.',
  'es-ES': 'El frontal (serve/server.py). Por defecto, engines/strata/runtime en la carpeta de la puerta de enlace, instalado con el motor. Cámbialo solo para usar otra copia.',
  'fr-FR': 'Le frontal (serve/server.py). Par défaut : engines/strata/runtime dans le dossier de la passerelle, installé avec le moteur. À modifier seulement pour une autre copie.',
  'ja-JP': 'フロントエンド（serve/server.py）。既定はゲートウェイホームの engines/strata/runtime で、エンジンと一緒にインストールされます。別のコピーを使うときだけ変更します。',
  'ko-KR': '프런트엔드(serve/server.py)입니다. 기본값은 게이트웨이 홈의 engines/strata/runtime이며 엔진과 함께 설치됩니다. 다른 사본을 쓸 때만 바꾸세요.',
  'pt-BR': 'O front-end (serve/server.py). Padrão: engines/strata/runtime na pasta do gateway, instalado com o motor. Altere só para usar outra cópia.',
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
  'en-US': 'int8 halves the KV memory; fp16 is the engine default.',
  'zh-CN': 'int8 把 KV 显存减半；fp16 是引擎默认值。',
  'de-DE': 'int8 halbiert den KV-Speicher; fp16 ist der Standard der Engine.',
  'es-ES': 'int8 reduce a la mitad la memoria KV; fp16 es el valor por defecto del motor.',
  'fr-FR': 'int8 divise par deux la mémoire KV ; fp16 est la valeur par défaut du moteur.',
  'ja-JP': 'int8 は KV メモリを半分に、fp16 はエンジンの既定値です。',
  'ko-KR': 'int8은 KV 메모리를 절반으로 줄이고, fp16은 엔진 기본값입니다.',
  'pt-BR': 'int8 reduz pela metade a memória KV; fp16 é o padrão do motor.',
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
  'en-US': 'Empty = one at a time; the engine clamps to what VRAM fits. Each slot costs ~0.56 GiB of VRAM and slows single requests on smaller cards, so empty is usually best.',
  'zh-CN': '留空 = 逐个处理；引擎会按显存自动裁剪。每个槽位约多占 0.56 GiB 显存，显存小的单卡上会拖慢单请求，通常留空最好。',
  'de-DE': 'Leer = nacheinander; die Engine begrenzt auf das, was der VRAM hergibt. Jeder Slot kostet ~0,56 GiB und bremst Einzelanfragen auf kleineren Karten — leer ist meist am besten.',
  'es-ES': 'Vacío = una tras otra; el motor lo recorta según la VRAM. Cada ranura cuesta ~0,56 GiB y ralentiza las peticiones sueltas en tarjetas pequeñas, así que vacío suele ser lo mejor.',
  'fr-FR': 'Vide = une à la fois ; le moteur plafonne selon la VRAM. Chaque slot coûte ~0,56 Gio et ralentit les requêtes isolées sur les petites cartes — vide est généralement le mieux.',
  'ja-JP': '空欄 = 1 件ずつ。エンジンが VRAM に合わせて自動調整します。各スロットは約 0.56 GiB を使い、小型の単一 GPU では単発リクエストが遅くなるため、通常は空欄のままが最適です。',
  'ko-KR': '비우면 = 한 번에 하나. 엔진이 VRAM에 맞게 자동으로 줄입니다. 슬롯당 약 0.56 GiB를 쓰고 작은 단일 카드에서는 단일 요청이 느려지므로 보통 비워 두는 것이 좋습니다.',
  'pt-BR': 'Vazio = uma por vez; o motor limita ao que a VRAM comporta. Cada slot custa ~0,56 GiB e deixa a requisição única mais lenta em placas pequenas — vazio costuma ser o melhor.',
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
  'en-US': 'Where packs/, models/ and mtp/ live. Defaults to engines/strata/data under the gateway home.',
  'zh-CN': 'packs/、models/、mtp/ 所在目录。默认是网关主目录下的 engines/strata/data。',
  'de-DE': 'Hier liegen packs/, models/ und mtp/. Standard ist engines/strata/data im Gateway-Home.',
  'es-ES': 'Donde viven packs/, models/ y mtp/. Por defecto, engines/strata/data en la carpeta de la puerta de enlace.',
  'fr-FR': 'Là où se trouvent packs/, models/ et mtp/. Par défaut : engines/strata/data dans le dossier de la passerelle.',
  'ja-JP': 'packs/、models/、mtp/ のあるディレクトリ。既定はゲートウェイホームの engines/strata/data です。',
  'ko-KR': 'packs/, models/, mtp/가 있는 디렉터리입니다. 기본값은 게이트웨이 홈의 engines/strata/data입니다.',
  'pt-BR': 'Onde ficam packs/, models/ e mtp/. Padrão: engines/strata/data na pasta do gateway.',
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

export const strataEstimateDetail = {
  'en-US': 'Strata vendor estimate for this dedicated shape pack under a CUDA card: weights, KV / working memory and the routed experts the card holds; RAM counts the host-side part (PLE / Engram tables, experts the card cannot hold, vision / host cache) without the OS or driver reserve. Runtime scratch and other programs are excluded.',
  'zh-CN': 'Strata 厂商估算（按 CUDA 显卡）：专用形状包的权重、KV / 工作内存与显卡可容纳的路由专家；内存计主机侧部分（PLE / Engram 表、显卡放不下的专家、视觉 / 主机缓存），不含系统与驱动预留。不含运行时临时缓冲及其他程序占用。',
  'de-DE': 'Strata-Herstellerschätzung für dieses dedizierte Shape-Pack auf einer CUDA-Karte: Gewichte, KV-/Arbeitsspeicher und die auf der Karte gehaltenen Experten; RAM zählt den Host-Anteil (PLE-/Engram-Tabellen, nicht auf der Karte gehaltene Experten, Vision-/Host-Cache) ohne Betriebssystem- oder Treiberreserve. Laufzeittemporärspeicher und andere Programme sind nicht enthalten.',
  'es-ES': 'Estimación del fabricante de Strata para este paquete de forma dedicado en una tarjeta CUDA: pesos, memoria KV / de trabajo y los expertos enrutados que caben en la tarjeta; la RAM cuenta la parte del host (tablas PLE / Engram, expertos que no caben en la tarjeta, visión / caché del host) sin la reserva del sistema ni del controlador. Se excluyen los temporales de ejecución y otros programas.',
  'fr-FR': 'Estimation de l’éditeur Strata pour ce pack de forme dédié sur une carte CUDA : poids, mémoire KV / de travail et les experts routés tenus par la carte ; la RAM compte la part hôte (tables PLE / Engram, experts que la carte ne peut pas tenir, vision / cache hôte) sans la réserve du système ni du pilote. Les tampons temporaires d’exécution et les autres programmes sont exclus.',
  'ja-JP': 'CUDA カード向け Strata ベンダー推定です。専用シェイプパックの重み、KV / 作業メモリ、カードに収まるルーテッドエキスパートを VRAM に、ホスト側の部分（PLE / Engram テーブル、カードに収まらないエキスパート、視覚 / ホストキャッシュ）を RAM に計上します。OS やドライバーの予約、実行時の一時バッファ、他のプログラムは含みません。',
  'ko-KR': 'CUDA 카드 기준 Strata 벤더 추정입니다. 전용 셰이프 팩의 가중치, KV / 작업 메모리, 카드에 들어가는 라우팅 전문가를 VRAM으로, 호스트 측 부분(PLE / Engram 표, 카드에 들어가지 않는 전문가, 비전 / 호스트 캐시)을 RAM으로 계산하며 OS와 드라이버 예약은 제외합니다. 런타임 임시 버퍼와 다른 프로그램은 포함하지 않습니다.',
  'pt-BR': 'Estimativa do fornecedor Strata para este pacote de forma dedicado em uma placa CUDA: pesos, memória KV / de trabalho e os especialistas roteados que a placa comporta; a RAM conta a parte do host (tabelas PLE / Engram, especialistas que a placa não comporta, visão / cache do host) sem a reserva do sistema nem do driver. Buffers temporários de execução e outros programas ficam de fora.',
};
