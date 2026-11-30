export const AMAZON_AFFILIATE_TAG = 'bastelar-21';
export const AMAZON_ES_ORIGIN = 'https://www.amazon.es';

export const AFFILIATE_DISCLOSURE =
  'En calidad de Afiliado de Amazon España, obtengo ingresos por las compras adscritas que cumplen los requisitos aplicables, sin ningún coste adicional para ti. Los precios mostrados son orientativos y pueden variar en Amazon.es.';

/**
 * Fuerza exclusivamente el dominio https://www.amazon.es y el identificador
 * oficial tag=bastelar-21 en cualquier URL o consulta de búsqueda de producto.
 */
export function buildAmazonEsAffiliateUrl(searchTermsOrUrl: string): string {
  const trimmed = searchTermsOrUrl.trim();

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      parsed.protocol = 'https:';
      parsed.hostname = 'www.amazon.es';
      parsed.port = '';
      parsed.searchParams.set('tag', AMAZON_AFFILIATE_TAG);
      return parsed.toString();
    } catch {
      // Fallback to amazon.es search if URL is malformed
    }
  }

  const searchUrl = new URL(`${AMAZON_ES_ORIGIN}/s`);
  searchUrl.searchParams.set('k', trimmed);
  searchUrl.searchParams.set('tag', AMAZON_AFFILIATE_TAG);
  return searchUrl.toString();
}

export interface AffiliateProduct {
  id: string;
  category: string;
  title: string;
  description: string;
  indicativePrice: string;
  imageSrc: string;
  imageAlt: string;
  url: string;
  ctaLabel: string;
}

export const RECOMMENDED_C1_PRODUCTS: AffiliateProduct[] = [
  {
    id: 'auriculares-anc-estudio',
    category: 'Top Ventas · Concentración',
    title: 'Auriculares Inalámbricos Cancelación de Ruido (ANC)',
    description:
      'Aislamiento acústico activo para sesiones largas de test y lectura normativa sin distracciones.',
    indicativePrice: '~49,99 €',
    imageSrc: '/src/assets/images/prod_auriculares_anc_1796036933995.jpg',
    imageAlt: 'Auriculares inalámbricos negros con cancelación de ruido activa',
    url: buildAmazonEsAffiliateUrl('auriculares inalambricos cancelacion de ruido bluetooth'),
    ctaLabel: 'Ver oferta en Amazon.es',
  },
  {
    id: 'lampara-led-escritorio',
    category: 'Top Ventas · Escritorio',
    title: 'Lámpara LED de Escritorio con Regulador y Puerto USB',
    description:
      'Iluminación sin parpadeos con ajuste de temperatura de color para estudiar sin fatiga visual.',
    indicativePrice: '~27,90 €',
    imageSrc: '/src/assets/images/prod_lampara_escritorio_1796036933669.jpg',
    imageAlt: 'Lámpara LED minimalista de escritorio con brazo articulado',
    url: buildAmazonEsAffiliateUrl('lampara led escritorio regulable puerto usb estudio'),
    ctaLabel: 'Ver precio en Amazon.es',
  },
  {
    id: 'kit-estudio-opositor',
    category: 'Productividad Opositor',
    title: 'Atril Ergonómico + Cronómetro Digital y Subrayadores',
    description:
      'Soporte postural para leyes impresas y temporizador silencioso para controlar el ritmo de examen INAP.',
    indicativePrice: '~24,90 €',
    imageSrc: '/src/assets/images/prod_ergonomia_estudio_1795860969240.jpg',
    imageAlt: 'Atril ergonómico de aluminio con cronómetro digital de estudio y subrayadores',
    url: buildAmazonEsAffiliateUrl('atril lectura libros ergonomico estudio cronometro oposiciones'),
    ctaLabel: 'Ver pack en Amazon.es',
  },
  {
    id: 'temario-c1-completo',
    category: 'Temario Oficial C1',
    title: 'Temario Completo y Test Administrativo del Estado (C1)',
    description:
      'Manuales actualizados con los 6 bloques oficiales, supuestos prácticos resueltos y ofimática.',
    indicativePrice: '~39,90 €',
    imageSrc: '/src/assets/images/prod_temario_c1_1795860967258.jpg',
    imageAlt: 'Temario completo de oposiciones Administrativo del Estado C1 en dos volúmenes',
    url: buildAmazonEsAffiliateUrl('temario test administrativo del estado c1 oposiciones'),
    ctaLabel: 'Ver libro en Amazon.es',
  },
];
