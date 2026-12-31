/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
// @ts-check

import react from '@astrojs/react';

import starlight from '@astrojs/starlight';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig, passthroughImageService } from 'astro/config';
import astroD2 from 'astro-d2';
import * as fs from 'fs';
import starlightBlog from 'starlight-blog';
import starlightLinksValidator from 'starlight-links-validator';
import starlightVideos from 'starlight-videos';

import remarkLinkValidator from './src/plugins/remark-link-validator.ts';
import remarkOptionFilter from './src/plugins/remark-option-filter.ts';
import remarkTabFilter from './src/plugins/remark-tab-filter.ts';

/**
 * Load a grammar Shiki doesn't bundle.
 */
const syntax = (name) => ({
  ...JSON.parse(
    fs.readFileSync(`./src/syntax/${name}/${name}.tmLanguage.json`, 'utf-8'),
  ),
  name,
});

const basePath = process.env.DOCS_BASE_PATH || '/nx-plugin-for-aws';
const site = 'https://awslabs.github.io';
/** Absolute, since a link preview is fetched by a crawler with no page to resolve against. */
const previewImage = `${site}${basePath}/og-image.png`;

// https://astro.build/config
export default defineConfig({
  site,
  base: basePath,
  redirects: {
    '/': `${basePath}/en`,
  },
  image: {
    service: passthroughImageService(),
  },
  outDir: './dist',
  markdown: {
    shikiConfig: {
      langs: [syntax('smithy'), syntax('cedar'), syntax('ejs')],
    },
    remarkPlugins: [remarkLinkValidator, remarkOptionFilter, remarkTabFilter],
  },
  integrations: [
    starlight({
      title: '@aws/nx-plugin',
      favicon: '/favicon.png',
      social: [
        {
          icon: 'slack',
          label: 'Slack',
          href: 'https://cdk-dev.slack.com/archives/C0AG11EUHM4',
        },
        {
          icon: 'github',
          label: 'GitHub',
          href: 'https://github.com/awslabs/nx-plugin-for-aws',
        },
      ],
      head: [
        {
          tag: 'link',
          attrs: {
            rel: 'icon',
            type: 'image/svg+xml',
            sizes: 'any',
            href: `${basePath}/favicon.svg`,
          },
        },
        {
          tag: 'meta',
          attrs: { property: 'og:image', content: previewImage },
        },
        {
          tag: 'meta',
          attrs: { property: 'og:image:width', content: '1200' },
        },
        {
          tag: 'meta',
          attrs: { property: 'og:image:height', content: '630' },
        },
        {
          tag: 'meta',
          attrs: {
            property: 'og:image:alt',
            content:
              'The three steps from creating a workspace to an AI assistant running the generators, and the diagram of the workspace they build.',
          },
        },
        {
          tag: 'meta',
          attrs: { name: 'twitter:card', content: 'summary_large_image' },
        },
        {
          tag: 'meta',
          attrs: { name: 'twitter:image', content: previewImage },
        },
      ],
      components: {
        Header: './src/components/header.astro',
        PageSidebar: './src/components/page-sidebar.astro',
        MarkdownContent: './src/components/markdown-content.astro',
        PageTitle: './src/components/page-title.astro',
        ThemeProvider: './src/components/theme-provider.astro',
      },
      tableOfContents: {
        minHeadingLevel: 2,
        maxHeadingLevel: 4,
      },
      defaultLocale: 'en',
      locales: {
        en: {
          label: 'English',
        },
        jp: {
          label: '日本語',
        },
        ko: {
          label: '한국어',
        },
        fr: {
          label: 'Français',
        },
        it: {
          label: 'Italiano',
        },
        es: {
          label: 'Español',
        },
        pt: {
          label: 'Português',
        },
        zh: {
          label: '中文',
        },
        vi: {
          label: 'Tiếng Việt',
        },
      },
      sidebar: [
        {
          label: 'Getting Started',
          translations: {
            jp: '始めましょう',
            ko: '시작하기',
            fr: 'Commencer',
            it: 'Iniziare',
            es: 'Comenzar',
            pt: 'Começar',
            zh: '开始使用',
            vi: 'Bắt đầu',
          },
          items: [
            {
              label: 'Concepts',
              link: '/get_started/concepts',
              translations: {
                jp: 'コンセプト',
                ko: '개념',
                fr: 'Concepts',
                it: 'Concetti',
                es: 'Conceptos',
                pt: 'Conceitos',
                zh: '概念',
                vi: 'Khái niệm',
              },
            },
            {
              label: 'Quick start',
              link: '/get_started/quick-start',
              translations: {
                jp: 'クイックスタート',
                ko: '빠른 시작',
                fr: 'Démarrage rapide',
                it: 'Avvio rapido',
                es: 'Inicio rápido',
                pt: 'Início rápido',
                zh: '快速开始',
                vi: 'Bắt đầu nhanh',
              },
            },
            {
              label: 'Building with AI',
              link: '/get_started/building-with-ai',
              translations: {
                jp: 'AIでの構築',
                ko: 'AI로 구축하기',
                fr: "Construire avec l'IA",
                it: "Costruire con l'IA",
                es: 'Construyendo con IA',
                pt: 'Construindo com IA',
                zh: '使用 AI 构建',
                vi: 'Xây dựng với AI',
              },
            },
            {
              label: 'Workspaces',
              link: '/guides/workspace',
              translations: {
                jp: 'ワークスペース',
                ko: '워크스페이스',
                fr: 'Espaces de travail',
                it: 'Workspace',
                es: 'Espacios de trabajo',
                pt: 'Espaços de trabalho',
                zh: '工作区',
                vi: 'Không gian làm việc',
              },
            },
            {
              label: 'Upgrading your workspace',
              link: '/get_started/upgrading',
              translations: {
                jp: 'ワークスペースのアップグレード',
                ko: '워크스페이스 업그레이드',
                fr: 'Mettre à niveau votre espace de travail',
                it: 'Aggiornare il workspace',
                es: 'Actualizar tu espacio de trabajo',
                pt: 'Atualizando seu espaço de trabalho',
                zh: '升级您的工作区',
                vi: 'Nâng cấp không gian làm việc',
              },
            },
            {
              label: 'Add to an existing project',
              link: '/get_started/existing-project',
              translations: {
                jp: '既存のプロジェクトに追加',
                ko: '기존 프로젝트에 추가',
                fr: 'Ajouter à un projet existant',
                it: 'Aggiungere a un progetto esistente',
                es: 'Añadir a un proyecto existente',
                pt: 'Adicionar a um projeto existente',
                zh: '添加到现有项目',
                vi: 'Thêm vào dự án hiện có',
              },
            },
            {
              label: 'Tutorials',
              translations: {
                jp: 'チュートリアル',
                ko: '튜토리얼',
                fr: 'Tutoriels',
                it: 'Tutorial',
                es: 'Tutoriales',
                pt: 'Tutoriais',
                zh: '教程',
                vi: 'Hướng dẫn',
              },
              items: [
                {
                  label: 'Agentic AI Dungeon Game',
                  translations: {
                    jp: 'エージェント型AIダンジョンゲーム',
                    ko: '에이전트 AI 던전 게임',
                    fr: 'Jeu de donjon IA agentique',
                    it: 'Gioco del dungeon con IA agente',
                    es: 'Juego de mazmorra con IA agéntica',
                    pt: 'Jogo de masmorra com IA agêntica',
                    zh: '智能体 AI 地下城游戏',
                    vi: 'Trò chơi hầm ngục AI tác nhân',
                  },
                  collapsed: true,
                  items: [
                    {
                      label: 'Overview',
                      translations: {
                        jp: '概要',
                        ko: '개요',
                        fr: 'Aperçu',
                        it: 'Panoramica',
                        es: 'Visión general',
                        pt: 'Visão geral',
                        zh: '概述',
                        vi: 'Tổng quan',
                      },
                      link: '/get_started/tutorials/dungeon-game/overview',
                    },
                    {
                      label: '1. Set up a monorepo',
                      translations: {
                        jp: '1. モノレポのセットアップ',
                        ko: '1. 모노레포 설정',
                        fr: '1. Configuration du monorepo',
                        it: '1. Configurazione monorepo',
                        es: '1. Configuración de monorepo',
                        pt: '1. Configuração do monorepo',
                        zh: '1. Monorepo 设置',
                        vi: '1. Thiết lập monorepo',
                      },
                      link: '/get_started/tutorials/dungeon-game/1',
                    },
                    {
                      label:
                        '2. Implement the Game API and Inventory MCP server',
                      translations: {
                        jp: '2. ゲームAPIとインベントリMCP',
                        ko: '2. 게임 API 및 인벤토리 MCP',
                        fr: "2. API du jeu et MCP d'inventaire",
                        it: '2. API del gioco e MCP inventario',
                        es: '2. API del juego y MCP de inventario',
                        pt: '2. API do jogo e MCP de inventário',
                        zh: '2. 游戏 API 和库存 MCP',
                        vi: '2. Triển khai API trò chơi và máy chủ MCP kho đồ',
                      },
                      link: '/get_started/tutorials/dungeon-game/2',
                    },
                    {
                      label: '3. Implement the Story Agent',
                      translations: {
                        jp: '3. ストーリーエージェント',
                        ko: '3. 스토리 에이전트',
                        fr: "3. Agent d'histoire",
                        it: '3. Agente della storia',
                        es: '3. Agente de historia',
                        pt: '3. Agente de história',
                        zh: '3. 故事智能体',
                        vi: '3. Triển khai tác nhân câu chuyện',
                      },
                      link: '/get_started/tutorials/dungeon-game/3',
                    },
                    {
                      label: '4. Build the UI',
                      translations: {
                        jp: '4. UI',
                        ko: '4. UI',
                        fr: '4. UI',
                        it: '4. UI',
                        es: '4. UI',
                        pt: '4. UI',
                        zh: '4. UI',
                        vi: '4. Xây dựng giao diện',
                      },
                      link: '/get_started/tutorials/dungeon-game/4',
                    },
                    {
                      label: 'Optional: Greengrass dice',
                      translations: {
                        jp: 'オプション: Greengrassでサイコロを振る',
                        ko: '선택 사항: Greengrass로 주사위 굴리기',
                        fr: 'Optionnel : lancer des dés avec Greengrass',
                        it: 'Opzionale: lancia i dadi con Greengrass',
                        es: 'Opcional: lanza dados con Greengrass',
                        pt: 'Opcional: role dados com Greengrass',
                        zh: '可选：使用 Greengrass 掷骰子',
                        vi: 'Tùy chọn: tung xúc xắc với Greengrass',
                      },
                      link: '/get_started/tutorials/dungeon-game/greengrass-dice',
                    },
                    {
                      label: 'Wrap up',
                      translations: {
                        jp: 'まとめ',
                        ko: '마무리',
                        fr: 'Conclusion',
                        it: 'Conclusione',
                        es: 'Conclusión',
                        pt: 'Conclusão',
                        zh: '总结',
                        vi: 'Kết thúc',
                      },
                      link: '/get_started/tutorials/dungeon-game/wrap-up',
                    },
                  ],
                },
                {
                  label: 'Contribute a generator',
                  translations: {
                    jp: 'ジェネレーターを貢献',
                    ko: '제너레이터 기여',
                    fr: 'Contribuer un générateur',
                    it: 'Contribuire un generatore',
                    es: 'Contribuir un generador',
                    pt: 'Contribuir um gerador',
                    zh: '贡献生成器',
                    vi: 'Đóng góp trình tạo',
                  },
                  link: '/get_started/tutorials/contribute-generator',
                },
                {
                  label: 'Greengrass MQTT',
                  translations: {
                    jp: 'Greengrass MQTT',
                    ko: 'Greengrass MQTT',
                    fr: 'MQTT Greengrass',
                    it: 'MQTT Greengrass',
                    es: 'MQTT de Greengrass',
                    pt: 'MQTT do Greengrass',
                    zh: 'Greengrass MQTT',
                    vi: 'MQTT Greengrass',
                  },
                  collapsed: true,
                  items: [
                    {
                      label: 'Overview',
                      translations: {
                        jp: '概要',
                        ko: '개요',
                        fr: 'Aperçu',
                        it: 'Panoramica',
                        es: 'Visión general',
                        pt: 'Visão geral',
                        zh: '概述',
                        vi: 'Tổng quan',
                      },
                      link: '/get_started/tutorials/greengrass/overview',
                    },
                    {
                      label: '1. Create the component',
                      translations: {
                        jp: '1. コンポーネントを作成する',
                        ko: '1. 컴포넌트 생성',
                        fr: '1. Créer le composant',
                        it: '1. Creare il componente',
                        es: '1. Crear el componente',
                        pt: '1. Criar o componente',
                        zh: '1. 创建组件',
                        vi: '1. Tạo component',
                      },
                      link: '/get_started/tutorials/greengrass/1',
                    },
                    {
                      label: '2. Provision the core device',
                      translations: {
                        jp: '2. コアデバイスのプロビジョニング',
                        ko: '2. 코어 디바이스 프로비저닝',
                        fr: '2. Provisionner le périphérique principal',
                        it: '2. Provisioning del dispositivo core',
                        es: '2. Aprovisionar el dispositivo central',
                        pt: '2. Provisionar o dispositivo central',
                        zh: '2. 配置核心设备',
                        vi: '2. Cung cấp thiết bị lõi',
                      },
                      link: '/get_started/tutorials/greengrass/2',
                    },
                    {
                      label: '3. Deploy, observe and update',
                      translations: {
                        jp: '3. デプロイ、監視、更新',
                        ko: '3. 배포, 관찰 및 업데이트',
                        fr: '3. Déployer, observer et mettre à jour',
                        it: '3. Distribuire, osservare e aggiornare',
                        es: '3. Desplegar, observar y actualizar',
                        pt: '3. Implantar, observar e atualizar',
                        zh: '3. 部署、观察和更新',
                        vi: '3. Triển khai, quan sát và cập nhật',
                      },
                      link: '/get_started/tutorials/greengrass/3',
                    },
                    {
                      label: '4. Remove and clean up',
                      translations: {
                        jp: '4. 削除とクリーンアップ',
                        ko: '4. 제거 및 정리',
                        fr: '4. Supprimer et nettoyer',
                        it: '4. Rimuovere e pulire',
                        es: '4. Eliminar y limpiar',
                        pt: '4. Remover e limpar',
                        zh: '4. 移除和清理',
                        vi: '4. Xóa và dọn dẹp',
                      },
                      link: '/get_started/tutorials/greengrass/cleanup',
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          label: 'Generators',
          translations: {
            jp: 'ジェネレーター',
            ko: '제너레이터',
            fr: 'Générateurs',
            it: 'Generatori',
            es: 'Generadores',
            pt: 'Geradores',
            zh: '生成器',
            vi: 'Trình tạo',
          },
          items: [
            {
              label: 'Agentic',
              translations: {
                jp: 'エージェンティック',
                ko: '에이전틱',
                fr: 'Agentique',
                it: 'Agentico',
                es: 'Agéntico',
                pt: 'Agêntico',
                zh: '智能体',
                vi: 'Tác nhân',
              },
              collapsed: true,
              items: [
                { label: 'ts#agent', link: '/guides/ts-agent' },
                { label: 'ts#agent#eval', link: '/guides/ts-agent-eval' },
                {
                  label: 'ts#agent#guardrails',
                  link: '/guides/ts-agent-guardrails',
                },
                { label: 'py#agent', link: '/guides/py-agent' },
                {
                  label: 'observability#langfuse',
                  link: '/guides/observability-langfuse',
                },
                {
                  label: 'py#agent#guardrails',
                  link: '/guides/py-agent-guardrails',
                },
                { label: 'ts#mcp-server', link: '/guides/ts-mcp-server' },
                { label: 'py#mcp-server', link: '/guides/py-mcp-server' },
                {
                  label: 'agentcore-gateway',
                  link: '/guides/agentcore-gateway',
                },
                {
                  label: 'agentcore-harness',
                  link: '/guides/agentcore-harness',
                },
                { label: 'ts#dcr-proxy', link: '/guides/ts-dcr-proxy' },
              ],
            },
            {
              label: 'API',
              translations: {
                jp: 'API',
                ko: 'API',
                fr: 'API',
                it: 'API',
                es: 'API',
                pt: 'API',
                zh: 'API',
                vi: 'API',
              },
              collapsed: true,
              items: [
                {
                  label: 'ts#api',
                  items: [
                    {
                      label: 'TypeScript APIs',
                      link: '/guides/ts-api',
                    },
                    {
                      label: 'tRPC',
                      link: '/guides/trpc',
                    },
                    {
                      label: 'oRPC',
                      link: '/guides/orpc',
                    },
                    {
                      label: 'Smithy',
                      link: '/guides/ts-smithy-api',
                    },
                  ],
                },
                {
                  label: 'py#api',
                  items: [
                    {
                      label: 'Python APIs',
                      link: '/guides/py-api',
                    },
                    {
                      label: 'FastAPI',
                      link: '/guides/fastapi',
                    },
                  ],
                },
                { label: 'ts#container', link: '/guides/ts-container' },
                { label: 'py#container', link: '/guides/py-container' },
                {
                  label: 'ts#verified-access',
                  link: '/guides/ts-verified-access',
                },
              ],
            },
            {
              label: 'Events',
              translations: {
                jp: 'イベント',
                ko: '이벤트',
                fr: 'Événements',
                it: 'Eventi',
                es: 'Eventos',
                pt: 'Eventos',
                zh: '事件',
                vi: 'Sự kiện',
              },
              collapsed: true,
              items: [
                {
                  label: 'ts#lambda-function',
                  link: '/guides/ts-lambda-function',
                },
                {
                  label: 'py#lambda-function',
                  link: '/guides/python-lambda-function',
                },
              ],
            },
            {
              label: 'Database',
              translations: {
                jp: 'データベース',
                ko: '데이터베이스',
                fr: 'Base de données',
                it: 'Database',
                es: 'Base de datos',
                pt: 'Banco de dados',
                zh: '数据库',
                vi: 'Cơ sở dữ liệu',
              },
              collapsed: true,
              items: [
                { label: 'ts#dynamodb', link: '/guides/ts-dynamodb' },
                { label: 'py#dynamodb', link: '/guides/py-dynamodb' },
                { label: 'ts#rdb', link: '/guides/ts-rdb' },
                { label: 'py#rdb', link: '/guides/py-rdb' },
              ],
            },
            {
              label: 'Frontend',
              translations: {
                jp: 'フロントエンド',
                ko: '프론트엔드',
                fr: 'Frontend',
                it: 'Frontend',
                es: 'Frontend',
                pt: 'Frontend',
                zh: '前端',
                vi: 'Giao diện',
              },
              collapsed: true,
              items: [
                {
                  label: 'ts#website',
                  items: [
                    {
                      label: 'Websites',
                      link: '/guides/website',
                    },
                    {
                      label: 'React',
                      link: '/guides/react-website',
                    },
                    {
                      label: 'Authentication',
                      link: '/guides/react-website-auth',
                    },
                    {
                      label: 'Identity Providers',
                      link: '/guides/react-website-auth-idp',
                    },
                  ],
                },
                {
                  label: 'ts#docs',
                  items: [
                    {
                      label: 'Documentation',
                      link: '/guides/docs',
                    },
                    {
                      label: 'Astro',
                      link: '/guides/astro-docs',
                    },
                  ],
                },
              ],
            },
            {
              label: 'Infrastructure',
              translations: {
                jp: 'インフラストラクチャ',
                ko: '인프라',
                fr: 'Infrastructure',
                it: 'Infrastruttura',
                es: 'Infraestructura',
                pt: 'Infraestrutura',
                zh: '基础设施',
                vi: 'Hạ tầng',
              },
              collapsed: true,
              items: [
                {
                  label: 'ts#infra',
                  link: '/guides/typescript-infrastructure',
                },
                {
                  label: 'terraform#project',
                  link: '/guides/terraform-project',
                },
              ],
            },
            {
              label: 'Tools',
              translations: {
                jp: 'ツール',
                ko: '도구',
                fr: 'Outils',
                it: 'Strumenti',
                es: 'Herramientas',
                pt: 'Ferramentas',
                zh: '工具',
                vi: 'Công cụ',
              },
              collapsed: true,
              items: [
                { label: 'license', link: '/guides/license' },
                { label: 'ts#nx-plugin', link: '/guides/ts-nx-plugin' },
                { label: 'ts#nx-generator', link: '/guides/nx-generator' },
                { label: 'ts#nx-migration', link: '/guides/nx-migration' },
              ],
            },
            {
              label: 'Foundation',
              translations: {
                jp: '基盤',
                ko: '기반',
                fr: 'Fondation',
                it: 'Fondamenta',
                es: 'Fundamentos',
                pt: 'Fundação',
                zh: '基础',
                vi: 'Nền tảng',
              },
              collapsed: true,
              items: [
                { label: 'ts#project', link: '/guides/typescript-project' },
                { label: 'py#project', link: '/guides/python-project' },
              ],
            },
            {
              label: 'Connecting Projects',
              translations: {
                jp: 'プロジェクトの接続',
                ko: '프로젝트 연결',
                fr: 'Connexion des projets',
                it: 'Connessione dei progetti',
                es: 'Conexión de proyectos',
                pt: 'Conexão de projetos',
                zh: '连接项目',
                vi: 'Kết nối dự án',
              },
              collapsed: true,
              items: [
                {
                  label: 'connection',
                  link: '/guides/connection',
                },
                {
                  label: 'Runtime Configuration',
                  link: '/guides/runtime-config',
                },
                {
                  label: 'Local Development',
                  link: '/guides/local-development',
                },
                {
                  label: 'AWS Emulator',
                  link: '/guides/aws-emulator',
                },
              ],
            },
            {
              label: 'IoT',
              translations: {
                jp: 'モノのインターネット',
                ko: '사물 인터넷',
                fr: 'Internet des objets',
                it: 'Internet delle cose',
                es: 'Internet de las cosas',
                pt: 'Internet das Coisas',
                zh: '物联网',
                vi: 'Internet vạn vật',
              },
              collapsed: true,
              items: [
                {
                  label: 'greengrass#component',
                  link: '/guides/greengrass-component',
                },
              ],
            },
          ],
        },
        {
          label: 'Best Practices',
          translations: {
            jp: 'ベストプラクティス',
            ko: '모범 사례',
            fr: 'Meilleures pratiques',
            it: 'Buone pratiche',
            es: 'Buenas prácticas',
            pt: 'Boas práticas',
            zh: '最佳实践',
            vi: 'Thực hành tốt nhất',
          },
          items: [
            {
              label: 'Docker bundling',
              translations: {
                jp: 'Dockerバンドリング',
                ko: 'Docker 번들링',
                fr: 'Bundling Docker',
                it: 'Bundling Docker',
                es: 'Empaquetado de Docker',
                pt: 'Empacotamento Docker',
                zh: 'Docker 打包',
                vi: 'Đóng gói Docker',
              },
              link: '/guides/docker-bundling',
            },
            {
              label: 'Security',
              translations: {
                jp: 'セキュリティ',
                ko: '보안',
                fr: 'Sécurité',
                it: 'Sicurezza',
                es: 'Seguridad',
                pt: 'Segurança',
                zh: '安全',
                vi: 'Bảo mật',
              },
              link: '/guides/security',
            },
          ],
        },
        {
          label: 'Troubleshooting',
          translations: {
            jp: 'トラブルシューティング',
            ko: '문제 해결',
            fr: 'Dépannage',
            it: 'Risoluzione dei problemi',
            es: 'Solución de problemas',
            pt: 'Solução de problemas',
            zh: '故障排除',
            vi: 'Khắc phục sự cố',
          },
          items: [
            {
              label: 'Nx',
              translations: {
                jp: 'Nx',
                ko: 'Nx',
                fr: 'Nx',
                it: 'Nx',
                es: 'Nx',
                pt: 'Nx',
                zh: 'Nx',
                vi: 'Nx',
              },
              link: '/troubleshooting/nx',
            },
            {
              label: 'Docker',
              translations: {
                jp: 'Docker',
                ko: 'Docker',
                fr: 'Docker',
                it: 'Docker',
                es: 'Docker',
                pt: 'Docker',
                zh: 'Docker',
                vi: 'Docker',
              },
              link: '/troubleshooting/docker',
            },
          ],
        },
        {
          label: 'Tools',
          translations: {
            jp: 'ツール',
            ko: '도구',
            fr: 'Outils',
            it: 'Strumenti',
            es: 'Herramientas',
            pt: 'Ferramentas',
            zh: '工具',
            vi: 'Công cụ',
          },
          items: [
            {
              label: 'Graph Builder',
              link: '/get_started/graph-builder',
              translations: {
                jp: 'グラフビルダー',
                ko: '그래프 빌더',
                fr: 'Constructeur de graphe',
                it: 'Costruttore di grafi',
                es: 'Constructor de grafos',
                pt: 'Construtor de grafos',
                zh: '图形构建器',
                vi: 'Trình tạo đồ thị',
              },
            },
          ],
        },
        {
          label: 'About',
          translations: {
            jp: '概要',
            ko: '소개',
            fr: 'À propos',
            it: 'Informazioni',
            es: 'Acerca de',
            pt: 'Sobre',
            zh: '关于',
            vi: 'Giới thiệu',
          },
          items: [
            {
              label: 'Usage Metrics',
              translations: {
                jp: '使用状況メトリクス',
                ko: '사용 지표',
                fr: "Métriques d'utilisation",
                it: 'Metriche di utilizzo',
                es: 'Métricas de uso',
                pt: 'Métricas de uso',
                zh: '使用指标',
                vi: 'Số liệu sử dụng',
              },
              link: '/about/metrics',
            },
          ],
          collapsed: true,
        },
      ],
      logo: {
        dark: './src/content/docs/assets/bulb-white.svg',
        light: './src/content/docs/assets/bulb-black.svg',
      },
      customCss: ['./src/styles/custom.css', './src/styles/tailwind.css'],
      plugins: [
        starlightLinksValidator({
          errorOnLocalLinks: false,
          errorOnRelativeLinks: false,
          errorOnInvalidHashes: false, // non en locales
        }),
        starlightVideos(),
        starlightBlog({
          authors: {
            adrian: {
              name: 'Adrian',
              title: 'Principal Software Engineer (AWS)',
              url: 'https://github.com/agdimech',
              picture: 'https://avatars.githubusercontent.com/u/51220968?v=4',
            },
            jack: {
              name: 'Jack',
              title: 'Senior Prototyping Engineer (AWS)',
              url: 'https://github.com/cogwirrel',
              picture: 'https://avatars.githubusercontent.com/u/1848603?v=4',
            },
          },
        }),
      ],
    }),
    astroD2({
      sketch: true,
      experimental: {
        useD2js: true,
      },
    }),
    react(),
  ],
  vite: {
    plugins: [tailwindcss()],
  },
});
