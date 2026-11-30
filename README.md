# TechCampus

Sistema web de gestão de uma associação educacional, desenvolvido como projeto técnico para apoiar a organização de pedidos, pagamentos, administração e retirada de produtos. O projeto também possui integração com um aplicativo mobile e uma máquina de retirada com ESP8266.

> **Projeto acadêmico e demonstrativo.** Os pagamentos são simulados; não utilize esta aplicação para processar transações financeiras reais.

## Visão geral

O TechCampus reúne em um único sistema os fluxos de gestão e atendimento da associação educacional. O backend disponibiliza uma API utilizada pelo próprio sistema e pelo aplicativo **APP-TC-IoT**.

### Principais módulos

- Área do aluno e área administrativa.
- Catálogo e gerenciamento de produtos.
- Fluxo de pedidos e acompanhamento de status.
- Registro e confirmação de pagamentos simulados.
- Geração e validação de token de retirada.
- Notificações relacionadas às operações do sistema.
- Integração com o aplicativo mobile e o dispositivo IoT.

## Imagens do projeto

Adicione as capturas de tela e fotos nas pastas indicadas e substitua os caminhos abaixo.

### Tela inicial
![Tela inicial do TechCampus](docs/images/tela-inicial.png)

### Área do aluno
![Área do aluno](docs/images/area-aluno.png)

### Painel administrativo
![Painel administrativo](docs/images/painel-admin.png)

### Catálogo e pedidos
![Catálogo e pedidos](docs/images/catalogo-pedidos.png)

### Máquina IoT
![Protótipo da máquina IoT](docs/images/maquina-iot.png)

## Tecnologias

- Node.js
- Express
- JavaScript
- SQLite com better-sqlite3
- Autenticação com JSON Web Token
- bcryptjs para proteção de senhas
- Multer para gerenciamento de arquivos enviados

## Requisitos

- Node.js LTS instalado.
- npm instalado.
- Git (opcional, para clonar o repositório).

## Instalação e execução

### Windows

1. Clone ou baixe este repositório.
2. Abra a pasta do projeto.
3. Execute o arquivo:

   ```bat
   INICIAR.bat
   ```

O inicializador verifica o Node.js e o npm, prepara o arquivo local `.env`, instala as dependências quando necessário, executa a preparação inicial e inicia o servidor.

### Linux Mint

No terminal, entre na pasta do projeto e execute:

```bash
chmod +x INICIAR-Linux.sh
./INICIAR-Linux.sh
```

O script prepara o ambiente e inicia o servidor. Mantenha o terminal aberto enquanto utilizar o sistema.

### Execução manual

Se preferir, configure e inicie manualmente:

```bash
cp .env.example .env
npm install
npm run setup
npm start
```

O endereço local padrão é:

```text
http://localhost:3022
```

A porta pode ser alterada pela variável `PORT` no arquivo `.env`.

## Primeiro acesso administrativo

A preparação inicial configura a conta administrativa com os dados definidos no arquivo local `.env`. Consulte o valor de `ADMIN_EMAIL` e siga o procedimento de senha apresentado pelo inicializador. Guarde as credenciais em local seguro.

Não publique o arquivo `.env` nem compartilhe credenciais.

## Integração com APP-TC-IoT e ESP8266

O fluxo de retirada integrada funciona da seguinte forma:

1. O aluno realiza um pedido no TechCampus.
2. O pagamento demonstrativo é confirmado no sistema.
3. O sistema disponibiliza um token de retirada.
4. O aluno informa o token de seis dígitos no aplicativo **APP-TC-IoT**.
5. O aplicativo consulta a API para validar o token e solicitar a autorização da máquina.
6. O backend registra um comando pendente para o dispositivo.
7. O ESP8266 consulta a fila de comandos autenticando-se com a chave configurada no servidor.
8. Quando recebe uma autorização válida, o dispositivo executa a liberação física.
9. Após a execução, o ESP8266 informa a conclusão ao backend, que atualiza o pedido e registra a retirada.

### Rotas principais da integração

| Método | Rota | Responsabilidade |
|---|---|---|
| `GET` | `/api/saude` | Verificar disponibilidade da API |
| `POST` | `/api/iot/validar` | Validar o token informado no aplicativo |
| `POST` | `/api/iot/autorizar` | Criar ou consultar a autorização da máquina |
| `GET` | `/api/iot/dispositivo/comando` | Disponibilizar comando ao ESP8266 |
| `POST` | `/api/iot/dispositivo/concluir` | Registrar a conclusão da retirada |

As rotas do dispositivo exigem a chave configurada no servidor e enviada no cabeçalho `x-iot-key`. Configure essa chave somente no ambiente local do servidor e no firmware autorizado. **Nunca publique a chave no GitHub.**

### Rede local para demonstração

Para utilizar o aplicativo em um celular físico:

1. Inicie o TechCampus no notebook.
2. Conecte notebook e celular à mesma rede Wi-Fi ou ao mesmo ponto de acesso.
3. Descubra o IP local do notebook.
   - Linux: `hostname -I`
   - Windows: `ipconfig`
4. Configure no arquivo `.env` do aplicativo o endereço `EXPO_PUBLIC_API_URL`, usando o IP do notebook e a porta do backend.
5. Teste no navegador do celular o endereço `http://IP_DO_NOTEBOOK:3022/api/saude`.

O IP acima deve ser substituído pelo endereço real da rede local. Não utilize `localhost` no celular físico.

## Estrutura geral

```text
TechCampus/
├── public/              # Arquivos públicos e interface web
├── src/
│   ├── routes/          # Rotas e endpoints da API
│   ├── database/        # Inicialização e acesso ao banco
│   └── ...              # Demais módulos da aplicação
├── uploads/             # Arquivos enviados (ambiente local)
├── INICIAR.bat          # Inicializador para Windows
├── INICIAR-Linux.sh     # Inicializador para Linux
├── setup-demo.js        # Preparação inicial do ambiente
├── index.js             # Entrada do servidor
├── package.json
└── README.md
```

## Configuração e segurança

- Utilize o arquivo `.env.example` como referência para criar seu `.env` local.
- Mantenha `.env`, banco de dados, uploads e dependências fora do controle de versão.
- Use chaves e senhas próprias no ambiente local.
- Não utilize dados pessoais reais em demonstrações públicas.
- Não exponha a chave do dispositivo IoT nem credenciais administrativas.

## Equipe e contexto

**TechCampus — Projeto de Desenvolvimento de Sistemas | SENAI**

Sistema desenvolvido para demonstrar a aplicação integrada de desenvolvimento web, banco de dados, aplicativo mobile e Internet das Coisas (IoT) em um cenário de gestão e retirada de produtos.
